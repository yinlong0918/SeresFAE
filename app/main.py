import os
import time
import uuid
from typing import List
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, db
from .seed import seed_if_empty, seed_users

app = FastAPI(title="赛力斯现场支持记录", docs_url="/docs")
STATIC = os.path.join(os.path.dirname(__file__), "..", "static")


@app.on_event("startup")
def startup():
    db.init()
    seed_if_empty()
    seed_users()


# ---------- auth ----------

class AuthIn(BaseModel):
    nickname: str
    pin: str = ""
    display_name: str = ""
    intro: str = ""


@app.get("/api/auth/users")
def auth_users():
    return auth.list_users()


@app.post("/api/auth/register", status_code=202)
def register(body: AuthIn):
    user = auth.register(body.nickname, body.pin, body.display_name, body.intro)
    return {"pending": True, "nickname": user["nickname"]}


@app.get("/api/admin/pending")
def admin_pending(admin=Depends(auth.admin_user)):
    return auth.pending_users()


class ApproveIn(BaseModel):
    user_id: int


@app.post("/api/admin/approve")
def admin_approve(body: ApproveIn, admin=Depends(auth.admin_user)):
    if not auth.approve(body.user_id):
        raise HTTPException(404, "用户不存在")
    return {"ok": True}


@app.post("/api/admin/reject")
def admin_reject(body: ApproveIn, admin=Depends(auth.admin_user)):
    if not auth.reject(body.user_id):
        raise HTTPException(404, "用户不存在或已审批")
    return {"ok": True}


@app.get("/api/admin/users")
def admin_users(admin=Depends(auth.admin_user)):
    return auth.all_users()


class RoleIn(BaseModel):
    user_id: int
    role: str


@app.post("/api/admin/role")
def admin_role(body: RoleIn, admin=Depends(auth.admin_user)):
    auth.set_role(body.user_id, body.role)
    return {"ok": True}


class DisableIn(BaseModel):
    user_id: int
    disabled: bool


class AliasIn(BaseModel):
    user_id: int
    alias: str = ""

@app.post("/api/admin/alias")
def admin_alias(body: AliasIn, admin=Depends(auth.admin_user)):
    auth.set_alias(body.user_id, body.alias)
    return {"ok": True}

@app.post("/api/admin/disable")
def admin_disable(body: DisableIn, admin=Depends(auth.admin_user)):
    auth.set_disabled(body.user_id, body.disabled, admin["id"])
    return {"ok": True}


@app.delete("/api/admin/users/{uid}")
def admin_delete_user(uid: int, admin=Depends(auth.admin_user)):
    auth.delete_user(uid, admin["id"])
    return {"ok": True}


def _log_login(user: dict, method: str):
    """登录事件进更改记录（record_id=0 占位）。"""
    with db.db() as conn:
        conn.execute(
            "INSERT INTO record_changes (record_id, user_id, user_name, field, new_value) VALUES (0,?,?,?,?)",
            (user["id"], user.get("display_name") or user.get("nickname") or "", "登录", method))


@app.post("/api/auth/login")
def login(body: AuthIn, resp: Response):
    user = auth.verify(body.nickname, body.pin)
    _log_login(user, "PIN")
    user["device_token"] = auth.issue_device_token(user["id"])
    resp.set_cookie(auth.SESSION_COOKIE, auth.issue_session(user["id"]), max_age=auth.SESSION_DAYS * 86400, httponly=True, samesite="lax")
    return user


@app.post("/api/auth/activate")
def activate(body: AuthIn, resp: Response):
    user = auth.set_pin(body.nickname, body.pin)
    _log_login(user, "首次设PIN")
    user["device_token"] = auth.issue_device_token(user["id"])
    resp.set_cookie(auth.SESSION_COOKIE, auth.issue_session(user["id"]), max_age=auth.SESSION_DAYS * 86400, httponly=True, samesite="lax")
    return user


class DeviceIn(BaseModel):
    token: str = ""


@app.post("/api/auth/device")
def device_login(body: DeviceIn, resp: Response):
    """本机记住的账号免PIN登录：设备凭证换会话。"""
    user = auth.user_by_device_token(body.token)
    _log_login(user, "免密")
    resp.set_cookie(auth.SESSION_COOKIE, auth.issue_session(user["id"]), max_age=auth.SESSION_DAYS * 86400, httponly=True, samesite="lax")
    return user


class PinChangeIn(BaseModel):
    old_pin: str = ""
    new_pin: str = ""


@app.post("/api/auth/change-pin")
def change_pin(body: PinChangeIn, user=Depends(auth.current_user)):
    auth.change_pin(user["id"], body.old_pin, body.new_pin)
    return {"ok": True}


@app.post("/api/auth/logout")
def logout(request: Request, resp: Response):
    token = request.cookies.get(auth.SESSION_COOKIE)
    if token:
        auth.drop_session(token)
    resp.delete_cookie(auth.SESSION_COOKIE)
    return {"ok": True}


# 导出文件临时中转：文件名带在 URL 里，分享/保存时文件名不丢
EXPORTS = {}
EXPORT_TTL = 3600

@app.post("/api/export")
async def export_store(request: Request, user=Depends(auth.current_user)):
    body = await request.body()
    if not body or len(body) > 40 * 1024 * 1024:
        raise HTTPException(400, "文件为空或过大")
    mime = request.headers.get("x-file-mime") or "application/octet-stream"
    token = uuid.uuid4().hex[:16]
    now = time.time()
    EXPORTS[token] = (body, mime, now)
    for k, v in list(EXPORTS.items()):
        if now - v[2] > EXPORT_TTL:
            EXPORTS.pop(k, None)
    return {"token": token}

@app.get("/export/{token}/{name}")
def export_get(token: str, name: str):
    item = EXPORTS.get(token)
    if not item:
        raise HTTPException(404, "链接已过期，请重新导出")
    body, mime, _ = item
    return Response(content=body, media_type=mime,
                    headers={"Content-Disposition": f"inline; filename*=UTF-8''{quote(name)}"})

@app.get("/api/me")
def me(user=Depends(auth.current_user)):
    return user


# ---------- records ----------

class RecordIn(BaseModel):
    vehicle_no: str = ""
    symptom: str = Field(min_length=1)
    cause: str = ""
    action: str = ""
    owner: str = ""
    expected_owner: str = ""
    status: str = "已记录"
    remark: str = ""
    reporter: str = ""
    report_date: str = ""
    sale_status: str = ""
    city: str = ""


FIELDS = "id, seq, vehicle_no, symptom, cause, action, owner, expected_owner, status, remark, reporter, report_date, sale_status, city, created_at, updated_at"


@app.get("/api/records")
def list_records(q: str = "", status: str = "", owner: str = "", reporter: str = "",
                 vno: str = "", date: str = "", sale_status: str = "", city: str = "", has_photo: str = "",
                 user=Depends(auth.current_user)):
    sql, args = f"SELECT {FIELDS} FROM records", []
    where = []
    if q:
        terms = [t for t in q.split("|") if t]
        ors = []
        for t in terms:
            ors.append("(vehicle_no LIKE ? OR symptom LIKE ? OR cause LIKE ? OR action LIKE ? OR owner LIKE ? OR expected_owner LIKE ? OR reporter LIKE ? OR remark LIKE ?)")
            args += [f"%{t}%"] * 8
        where.append("(" + " OR ".join(ors) + ")")
    if status:
        where.append("status=?")
        args.append(status)
    if owner:
        where.append("owner=?")
        args.append(owner)
    if reporter:
        where.append("reporter=?")
        args.append(reporter)
    if vno:
        where.append("vehicle_no=?")
        args.append(vno)
    if date:
        where.append("report_date LIKE ?")
        args.append(f"{date}%")
    if sale_status:
        where.append("sale_status=?")
        args.append(sale_status)
    if city:
        where.append("city=?")
        args.append(city)
    if has_photo in ("1", "true"):
        where.append("EXISTS (SELECT 1 FROM record_photos rp WHERE rp.record_id = records.id)")
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY report_date DESC, id DESC"
    with db.db() as conn:
        rows = conn.execute(sql, args).fetchall()
        photos = {}
        for p in conn.execute("SELECT id, record_id FROM record_photos ORDER BY id").fetchall():
            photos.setdefault(p["record_id"], []).append(p["id"])
    out = []
    for r in rows:
        d = dict(r)
        d["photo_ids"] = photos.get(d["id"], [])
        out.append(d)
    return out


CATS = {
    "不投图/无图": ["不投图", "不出图", "无图", "无调试光", "投图不亮", "投影不亮"],
    "掉频/降频文件": ["掉频", "降频"],
    "重影": ["重影"],
    "遮挡": ["遮挡"],
    "偏暗/亮度低": ["太暗", "过暗", "偏暗", "亮度低"],
    "歪针": ["歪针"],
    "陶瓷件碎裂": ["陶瓷"],
    "图幅/方向异常": ["图幅偏移", "投图过大", "反向", "翻转", "反转", "偏转"],
    "连接器问题": ["连接器"],
    "摆幅异常": ["摆幅"],
    "颜色异常": ["偏红", "偏黄", "偏蓝", "发紫", "颜色不一致", "偏蓝绿"],
    "标定/识别问题": ["标定不过", "识别失败", "识别异常", "棋盘格识别", "光斑识别"],
    "进水": ["进水"],
}
ACTS = {
    "换扫描器": ["换扫描器", "更换扫描器", "换右扫描器", "换左侧扫描器", "换右侧扫描器"],
    "换主机": ["换主机", "更换主机"],
    "换主控": ["换主控", "更换主控"],
    "换连接器": ["换连接器", "更换连接器"],
    "换陶瓷件": ["陶瓷"],
    "删降频/掉频文件": ["掉频", "降频"],
    "五步调节/标定": ["五步", "标定"],
    "升级/回退版本": ["升级", "刷回", "回退", "版本"],
    "诊断仪/调参": ["诊断仪", "调参", "调色", "上位机"],
    "重装/结构改进": ["重新安装", "结构改进", "支架", "垫高"],
}


def _count_kw(rows, text_fields, rules):
    counts = {k: 0 for k in rules}
    for r in rows:
        text = " ".join(r[f] or "" for f in text_fields)
        for label, kws in rules.items():
            if any(kw in text for kw in kws):
                counts[label] += 1
    return [{"label": k, "count": v, "kw": "|".join(rules[k])} for k, v in sorted(counts.items(), key=lambda x: -x[1]) if v > 0]


@app.get("/api/similar")
def similar(text: str = "", user=Depends(auth.current_user)):
    import re
    kws = set(re.findall(r"[0-9a-zA-Z]+|[一-鿿]", text or ""))
    if not kws:
        return []
    with db.db() as conn:
        rows = conn.execute(f"SELECT {FIELDS} FROM records").fetchall()
    scored = []
    for r in rows:
        hay = " ".join(r[f] or "" for f in ("vehicle_no", "symptom", "cause", "action", "remark"))
        score = sum(1 for kw in kws if kw in hay)
        if score:
            scored.append((score, r))
    scored.sort(key=lambda x: (-x[0], -x[1]["id"]))
    return [dict(r) for _, r in scored[:6]]


SUGGEST_COLS = {"symptom": "symptom", "cause": "cause", "action": "action", "owner": "owner"}


@app.get("/api/suggest")
def suggest(field: str, q: str = "", user=Depends(auth.current_user)):
    """某字段历史值的联想：按使用频次排名；有关键词时先按命中质量再按频次。返回前30条。"""
    col = SUGGEST_COLS.get(field)
    if not col:
        raise HTTPException(400, "bad field")
    import re
    kws = set(re.findall(r"[0-9a-zA-Z]+|[一-鿿]", q or ""))
    with db.db() as conn:
        rows = conn.execute(
            f"SELECT {col} v, COUNT(*) c FROM records WHERE {col} != '' GROUP BY {col}"
        ).fetchall()
    items = []
    for r in rows:
        v, c = r["v"], r["c"]
        if kws and not all(kw in v for kw in kws):
            continue
        items.append((0 if q and q in v else 1, -c, len(v), v))
    items.sort()
    return [v for *_, v in items[:30]]


@app.get("/api/stats")
def stats(user=Depends(auth.current_user)):
    with db.db() as conn:
        rows = conn.execute("SELECT * FROM records").fetchall()
        by_status = dict(conn.execute("SELECT status, COUNT(*) FROM records GROUP BY status").fetchall())
        by_reporter = [{"label": k or "未署名", "count": v} for k, v in
                       conn.execute("SELECT reporter, COUNT(*) FROM records GROUP BY reporter ORDER BY 2 DESC").fetchall()]
        by_date = [{"date": k, "count": v} for k, v in
                   conn.execute("SELECT substr(report_date,1,10), COUNT(*) FROM records WHERE report_date != '' GROUP BY 1 ORDER BY 1").fetchall()]
        by_owner = [{"label": k or "未定", "count": v} for k, v in
                    conn.execute("SELECT owner, COUNT(*) FROM records GROUP BY owner ORDER BY 2 DESC").fetchall()]
        by_vehicle = [{"label": k, "count": v} for k, v in
                      conn.execute("SELECT vehicle_no, COUNT(*) FROM records WHERE vehicle_no != '' GROUP BY vehicle_no ORDER BY 2 DESC, 1 LIMIT 10").fetchall()]
        daily_status = [dict(r) for r in conn.execute(
            "SELECT substr(report_date,1,10) d, status, COUNT(*) n FROM records WHERE report_date != '' GROUP BY d, status").fetchall()]
        by_sale = dict(conn.execute("SELECT sale_status, COUNT(*) FROM records GROUP BY sale_status").fetchall())
        by_city = [{"label": k or "未定", "count": v} for k, v in
                   conn.execute("SELECT city, COUNT(*) FROM records GROUP BY city ORDER BY 2 DESC").fetchall()]
        sale_status_matrix = [dict(r) for r in conn.execute(
            "SELECT sale_status g, status, COUNT(*) n FROM records GROUP BY g, status").fetchall()]
        n_photos = conn.execute("SELECT COUNT(DISTINCT record_id) FROM record_photos").fetchone()[0]
    return {
        "total": len(rows), "by_status": by_status, "by_reporter": by_reporter, "by_date": by_date,
        "by_owner": by_owner, "by_vehicle": by_vehicle, "daily_status": daily_status,
        "by_sale": by_sale, "by_city": by_city, "sale_status_matrix": sale_status_matrix, "n_photos": n_photos,
        "categories": _count_kw(rows, ("symptom", "cause"), CATS),
        "actions": _count_kw(rows, ("action", "remark"), ACTS),
    }


_CITY_NAMES = sorted(
    "北京 上海 天津 重庆 广州 深圳 成都 杭州 武汉 西安 南京 苏州 郑州 长沙 沈阳 青岛 宁波 大连 厦门 济南 "
    "哈尔滨 长春 福州 合肥 昆明 南昌 贵阳 南宁 太原 石家庄 兰州 乌鲁木齐 呼和浩特 海口 三亚 拉萨 西宁 银川 "
    "无锡 徐州 南通 常州 扬州 镇江 绍兴 嘉兴 金华 台州 温州 义乌 昆山 泉州 湛江 大同 东莞 佛山 珠海 汕头 "
    "惠州 中山 江门 洛阳 烟台 潍坊 临沂 济宁 威海 唐山 保定 廊坊 襄阳 宜昌 株洲 绵阳 南充 柳州 桂林 芜湖 "
    "赣州 九江 吉林 大庆 鞍山 咸阳 宝鸡 运城 临汾 新乡 焦作 许昌 南阳 商丘 周口 开封 安阳 沧州 衡水 邢台 "
    "邯郸 秦皇岛 张家口 日照 德州 聊城 滨州 菏泽 淄博 泰安 枣庄 马鞍山 安庆 阜阳 蚌埠 上饶 宜春 齐齐哈尔".split(),
    key=len, reverse=True)


def _guess_city(vno: str) -> str:
    """从车编号里识别城市名（已售车常写成 '12-08/合肥' '泉州' 这类）。"""
    for c in _CITY_NAMES:
        if c in (vno or ""):
            return c
    return ""


def _resolve_city(city: str, vno: str, sale_status: str, fallback: str = "") -> str:
    return city.strip() or _guess_city(vno) or ("重庆" if sale_status == "总装" else "") or fallback


@app.post("/api/records", status_code=201)
def create_record(body: RecordIn, user=Depends(auth.current_user)):
    uname = user.get("display_name") or user["nickname"]
    with db.db() as conn:
        cur = conn.execute(
            """INSERT INTO records (vehicle_no, symptom, cause, action, owner, expected_owner, status, remark, reporter, report_date, sale_status, city, created_by)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (body.vehicle_no.strip(), body.symptom.strip(), body.cause.strip(), body.action.strip(),
             body.owner.strip() or uname, body.owner.strip() or uname, body.status, body.remark.strip(),
             uname, body.report_date.strip(), body.sale_status.strip() or "已售",
             _resolve_city(body.city, body.vehicle_no, body.sale_status.strip()), user["id"]),
        )
        rid = cur.lastrowid
        log_change(conn, rid, user, "新增", "", f"{body.vehicle_no or '无车号'} {body.symptom.strip()[:50]}")
        return dict(conn.execute(f"SELECT {FIELDS} FROM records WHERE id=?", (rid,)).fetchone())


FIELD_LABELS = {"vehicle_no": "车编号", "symptom": "故障现象", "cause": "原因分析", "action": "处理措施",
                "owner": "解决人", "status": "状态", "remark": "备注",
                "reporter": "记录人", "report_date": "日期", "sale_status": "销售状态", "city": "城市"}


def log_change(conn, rid: int, user, field: str, old: str, new: str):
    conn.execute(
        "INSERT INTO record_changes (record_id, user_id, user_name, field, old_value, new_value) VALUES (?,?,?,?,?,?)",
        (rid, user["id"], user.get("display_name") or user["nickname"], field, str(old or ""), str(new or "")),
    )


@app.put("/api/records/{rid}")
def update_record(rid: int, body: RecordIn, user=Depends(auth.current_user)):
    with db.db() as conn:
        old = conn.execute(f"SELECT {FIELDS} FROM records WHERE id=?", (rid,)).fetchone()
        if not old:
            raise HTTPException(404, "记录不存在")
        names = {user.get("nickname"), user.get("display_name")} - {""}
        is_admin = user.get("role") == "admin"
        is_reporter = bool(old["reporter"]) and old["reporter"] in names
        is_solver = bool(old["owner"]) and old["owner"] in names
        owner_open = not (old["owner"] or "").strip()   # 解决人为空 → 所有人可编辑/认领
        SOLVER_FIELDS = {"cause", "action"}
        vals = {"owner": body.owner.strip(),
                "reporter": body.reporter.strip() or (old["reporter"] or "")}
        changed = []
        for k, label in FIELD_LABELS.items():
            new_v = vals.get(k, getattr(body, k) if hasattr(body, k) else "")
            new_v = new_v.strip() if isinstance(new_v, str) else new_v
            if (old[k] or "") != new_v:
                changed.append((k, label, new_v))
        full = is_reporter or owner_open
        denied = [
            label for k, label, new_v in changed
            if not is_admin and (
                k == "reporter" or
                (k in SOLVER_FIELDS and not (is_solver or full)) or
                (k == "remark" and not (full or is_solver)) or
                (k not in SOLVER_FIELDS and k != "remark" and not full)
            )
        ]
        if denied:
            raise HTTPException(403, "无权修改：" + "、".join(denied))
        conn.execute(
            """UPDATE records SET vehicle_no=?, symptom=?, cause=?, action=?, owner=?, expected_owner=?, status=?, remark=?,
               reporter=?, report_date=?, sale_status=?, city=?, updated_at=datetime('now','localtime') WHERE id=?""",
            (body.vehicle_no.strip(), body.symptom.strip(), body.cause.strip(), body.action.strip(),
             vals["owner"], vals["owner"], body.status, body.remark.strip(), vals["reporter"], body.report_date.strip(),
             body.sale_status.strip() or old["sale_status"] or "已售",
             _resolve_city(body.city, body.vehicle_no, body.sale_status.strip() or old["sale_status"] or "", old["city"] or ""),
             rid),
        )
        for k, label, new_v in changed:
            log_change(conn, rid, user, label, old[k], new_v)
        return dict(conn.execute(f"SELECT {FIELDS} FROM records WHERE id=?", (rid,)).fetchone())


class StatusIn(BaseModel):
    status: str


def _can_edit_status(user, reporter: str, owner: str = "") -> bool:
    if not (owner or "").strip():
        return True   # 解决人为空的记录所有人可改状态
    return user.get("role") == "admin" or bool(reporter) and reporter in (user.get("nickname"), user.get("display_name"))


@app.patch("/api/records/{rid}/status")
def patch_status(rid: int, body: StatusIn, user=Depends(auth.current_user)):
    if body.status not in ("已记录", "处理中", "待定", "已解决"):
        raise HTTPException(400, "状态无效")
    with db.db() as conn:
        old = conn.execute("SELECT status, reporter, owner FROM records WHERE id=?", (rid,)).fetchone()
        if not old:
            raise HTTPException(404, "记录不存在")
        if not _can_edit_status(user, old["reporter"] or "", old["owner"] or ""):
            raise HTTPException(403, "只有记录人和管理员可以修改状态")
        if old["status"] == body.status:
            return {"ok": True}
        conn.execute("UPDATE records SET status=?, updated_at=datetime('now','localtime') WHERE id=?",
                     (body.status, rid))
        log_change(conn, rid, user, "状态", old["status"], body.status)
    return {"ok": True}


class BatchIn(BaseModel):
    ids: List[int]
    status: str = ""
    reporter: str = ""
    owner: str = ""
    symptom: str = ""
    action: str = ""
    sale_status: str = ""
    city: str = ""
    delete: bool = False


@app.post("/api/records/batch")
def batch_update(body: BatchIn, user=Depends(auth.current_user)):
    if not body.ids:
        raise HTTPException(400, "未选择记录")
    if len(body.ids) > 500:
        raise HTTPException(400, "一次最多500条")
    is_admin = user.get("role") == "admin"
    if body.delete:
        if not is_admin:
            raise HTTPException(403, "只有管理员可以批量删除")
        deleted = 0
        files = []
        with db.db() as conn:
            for rid in body.ids:
                row = conn.execute("SELECT vehicle_no, symptom FROM records WHERE id=?", (rid,)).fetchone()
                if not row:
                    continue
                conn.execute("DELETE FROM records WHERE id=?", (rid,))
                files += conn.execute("SELECT filename FROM record_photos WHERE record_id=?", (rid,)).fetchall()
                conn.execute("DELETE FROM record_photos WHERE record_id=?", (rid,))
                log_change(conn, rid, user, "删除", f"{row['vehicle_no'] or '无车号'} {row['symptom'][:50]}", "")
                deleted += 1
        for f in files:
            try:
                os.remove(os.path.join(PHOTO_DIR, f["filename"]))
            except OSError:
                pass
        return {"ok": deleted, "denied": 0}
    if body.status and body.status not in ("已记录", "处理中", "待定", "已解决"):
        raise HTTPException(400, "状态无效")
    if body.sale_status and body.sale_status not in ("总装", "已售"):
        raise HTTPException(400, "销售状态无效")
    if not is_admin and body.reporter:
        raise HTTPException(403, "只有管理员可以批量修改记录人")
    names = {user.get("nickname"), user.get("display_name")} - {""}
    ok = denied = 0
    with db.db() as conn:
        for rid in body.ids:
            old = conn.execute("SELECT status, reporter, owner, symptom, action, sale_status, city FROM records WHERE id=?", (rid,)).fetchone()
            if not old:
                denied += 1
                continue
            sets, logs = {}, []
            owner_open = not (old["owner"] or "").strip()
            rep_ok = is_admin or owner_open or (old["reporter"] or "") in names
            if body.status and old["status"] != body.status:
                if not rep_ok:
                    denied += 1
                    continue
                sets["status"] = body.status
                logs.append(("状态", old["status"], body.status))
            if body.sale_status and (old["sale_status"] or "") != body.sale_status:
                if not rep_ok:
                    denied += 1
                    continue
                sets["sale_status"] = body.sale_status
                logs.append(("销售状态", old["sale_status"] or "", body.sale_status))
            if body.city and (old["city"] or "") != body.city:
                if not rep_ok:
                    denied += 1
                    continue
                sets["city"] = body.city
                logs.append(("城市", old["city"] or "", body.city))
            if body.symptom and (old["symptom"] or "") != body.symptom:
                if not rep_ok:
                    denied += 1
                    continue
                sets["symptom"] = body.symptom
                logs.append(("故障现象", old["symptom"] or "", body.symptom))
            if body.action and (old["action"] or "") != body.action:
                if not (rep_ok or (old["owner"] or "") in names):
                    denied += 1
                    continue
                sets["action"] = body.action
                logs.append(("处理措施", old["action"] or "", body.action))
            if body.owner:
                want_owner = "" if body.owner == "__clear__" else body.owner
                if (old["owner"] or "") != want_owner:
                    if not (rep_ok or (old["owner"] or "") in names):
                        denied += 1
                        continue
                    sets["owner"] = want_owner
                    sets["expected_owner"] = want_owner
                    logs.append(("解决人", old["owner"] or "", want_owner or "（空）"))
            if is_admin:
                if body.reporter and (old["reporter"] or "") != body.reporter:
                    sets["reporter"] = body.reporter
                    logs.append(("记录人", old["reporter"] or "", body.reporter))
            if not sets:
                continue
            conn.execute(
                "UPDATE records SET " + ", ".join(f"{k}=?" for k in sets) +
                ", updated_at=datetime('now','localtime') WHERE id=?",
                list(sets.values()) + [rid])
            for label, ov, nv in logs:
                log_change(conn, rid, user, label, ov, nv)
            ok += 1
    return {"ok": ok, "denied": denied}


@app.delete("/api/records/{rid}")
def delete_record(rid: int, user=Depends(auth.admin_user)):
    with db.db() as conn:
        row = conn.execute("SELECT vehicle_no, symptom FROM records WHERE id=?", (rid,)).fetchone()
        if not row:
            raise HTTPException(404, "记录不存在")
        conn.execute("DELETE FROM records WHERE id=?", (rid,))
        files = conn.execute("SELECT filename FROM record_photos WHERE record_id=?", (rid,)).fetchall()
        conn.execute("DELETE FROM record_photos WHERE record_id=?", (rid,))
        log_change(conn, rid, user, "删除", f"{row['vehicle_no'] or '无车号'} {row['symptom'][:50]}", "")
    for f in files:
        try:
            os.remove(os.path.join(PHOTO_DIR, f["filename"]))
        except OSError:
            pass
    return {"ok": True}


PHOTO_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "photos")


@app.post("/api/records/{rid}/photos", status_code=201)
async def add_photos(rid: int, files: List[UploadFile] = File(...), user=Depends(auth.current_user)):
    if len(files) > 9:
        raise HTTPException(400, "一次最多上传9张")
    os.makedirs(PHOTO_DIR, exist_ok=True)
    saved = []
    with db.db() as conn:
        if not conn.execute("SELECT id FROM records WHERE id=?", (rid,)).fetchone():
            raise HTTPException(404, "记录不存在")
        for f in files:
            data = await f.read()
            if len(data) > 12 * 1024 * 1024:
                raise HTTPException(400, "单张照片不能超过12MB")
            name = f"{rid}_{uuid.uuid4().hex[:12]}.jpg"
            with open(os.path.join(PHOTO_DIR, name), "wb") as fh:
                fh.write(data)
            cur = conn.execute("INSERT INTO record_photos (record_id, filename) VALUES (?,?)", (rid, name))
            saved.append(cur.lastrowid)
        log_change(conn, rid, user, "照片", "", f"上传{len(saved)}张")
    return {"ids": saved}


_HEIC_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heis", b"hevm", b"mif1", b"msf1"}


def _is_heic(path: str) -> bool:
    try:
        with open(path, "rb") as fh:
            head = fh.read(16)
        return head[4:8] == b"ftyp" and head[8:12] in _HEIC_BRANDS
    except OSError:
        return False


@app.get("/api/photos/{pid}")
def get_photo(pid: int, user=Depends(auth.current_user)):
    with db.db() as conn:
        row = conn.execute("SELECT filename FROM record_photos WHERE id=?", (pid,)).fetchone()
    if not row:
        raise HTTPException(404)
    path = os.path.join(PHOTO_DIR, row["filename"])
    if not os.path.isfile(path):
        raise HTTPException(404)
    if _is_heic(path):
        conv = path + ".conv.jpg"
        try:
            if not os.path.isfile(conv) or os.path.getmtime(conv) < os.path.getmtime(path):
                import pillow_heif
                pillow_heif.open_heif(path).to_pillow().save(conv, "JPEG", quality=88)
            if os.path.isfile(conv):
                path = conv
        except Exception:
            pass
    return FileResponse(path, media_type="image/jpeg")


@app.delete("/api/photos/{pid}")
def delete_photo(pid: int, user=Depends(auth.current_user)):
    with db.db() as conn:
        row = conn.execute("SELECT record_id, filename FROM record_photos WHERE id=?", (pid,)).fetchone()
        if not row:
            raise HTTPException(404)
        conn.execute("DELETE FROM record_photos WHERE id=?", (pid,))
        log_change(conn, row["record_id"], user, "照片", "删除1张", "")
    try:
        os.remove(os.path.join(PHOTO_DIR, row["filename"]))
    except OSError:
        pass
    return {"ok": True}


@app.get("/api/changes")
def list_changes(user_name: str = "", date: str = "", vno: str = "", user=Depends(auth.current_user)):
    sql = """SELECT c.id, c.record_id, c.user_name, c.field, c.old_value, c.new_value, c.changed_at,
                    r.vehicle_no, r.symptom
             FROM record_changes c LEFT JOIN records r ON r.id = c.record_id"""
    where, args = [], []
    if user_name:
        where.append("c.user_name = ?")
        args.append(user_name)
    if date:
        where.append("c.changed_at LIKE ?")
        args.append(f"{date}%")
    if vno:
        where.append("r.vehicle_no LIKE ?")
        args.append(f"%{vno}%")
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY c.id DESC LIMIT 300"
    with db.db() as conn:
        items = [dict(r) for r in conn.execute(sql, args).fetchall()]
        users = [r[0] for r in conn.execute(
            "SELECT DISTINCT user_name FROM record_changes WHERE user_name != '' ORDER BY 1").fetchall()]
    return {"items": items, "users": users}


@app.delete("/api/changes/{cid}")
def delete_change(cid: int, admin=Depends(auth.admin_user)):
    with db.db() as conn:
        cur = conn.execute("DELETE FROM record_changes WHERE id=?", (cid,))
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
    return {"ok": True}


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(os.path.join(STATIC, "index.html"),
                        headers={"Cache-Control": "no-cache"})


class NoCacheStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        resp = await super().get_response(path, scope)
        resp.headers["Cache-Control"] = "no-cache"
        return resp


app.mount("/static", NoCacheStaticFiles(directory=STATIC), name="static")
