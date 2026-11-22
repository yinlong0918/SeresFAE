import os

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, db
from .seed import seed_if_empty

app = FastAPI(title="赛力斯现场支持记录", docs_url="/docs")
STATIC = os.path.join(os.path.dirname(__file__), "..", "static")


@app.on_event("startup")
def startup():
    db.init()
    seed_if_empty()


# ---------- auth ----------

class AuthIn(BaseModel):
    nickname: str
    pin: str
    display_name: str = ""


@app.post("/api/auth/register")
def register(body: AuthIn, resp: Response):
    user = auth.register(body.nickname, body.pin, body.display_name)
    resp.set_cookie(auth.SESSION_COOKIE, auth.issue_session(user["id"]), max_age=auth.SESSION_DAYS * 86400, httponly=True, samesite="lax")
    return user


@app.post("/api/auth/login")
def login(body: AuthIn, resp: Response):
    user = auth.verify(body.nickname, body.pin)
    resp.set_cookie(auth.SESSION_COOKIE, auth.issue_session(user["id"]), max_age=auth.SESSION_DAYS * 86400, httponly=True, samesite="lax")
    return user


@app.post("/api/auth/logout")
def logout(request: Request, resp: Response):
    token = request.cookies.get(auth.SESSION_COOKIE)
    if token:
        auth.drop_session(token)
    resp.delete_cookie(auth.SESSION_COOKIE)
    return {"ok": True}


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
    status: str = "处理中"
    remark: str = ""
    report_date: str = ""


FIELDS = "id, seq, vehicle_no, symptom, cause, action, owner, status, remark, reporter, report_date, created_at, updated_at"


@app.get("/api/records")
def list_records(q: str = "", status: str = "", user=Depends(auth.current_user)):
    sql, args = f"SELECT {FIELDS} FROM records", []
    where = []
    if q:
        where.append("(vehicle_no LIKE ? OR symptom LIKE ? OR cause LIKE ? OR action LIKE ? OR owner LIKE ? OR reporter LIKE ? OR remark LIKE ?)")
        args += [f"%{q}%"] * 7
    if status:
        where.append("status=?")
        args.append(status)
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY report_date DESC, id DESC"
    with db.db() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/stats")
def stats(user=Depends(auth.current_user)):
    with db.db() as conn:
        by_status = dict(conn.execute("SELECT status, COUNT(*) FROM records GROUP BY status").fetchall())
        total = conn.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    return {"total": total, "by_status": by_status}


@app.post("/api/records", status_code=201)
def create_record(body: RecordIn, user=Depends(auth.current_user)):
    with db.db() as conn:
        cur = conn.execute(
            """INSERT INTO records (vehicle_no, symptom, cause, action, owner, status, remark, reporter, report_date, created_by)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (body.vehicle_no.strip(), body.symptom.strip(), body.cause.strip(), body.action.strip(),
             body.owner.strip(), body.status, body.remark.strip(),
             user.get("display_name") or user["nickname"], body.report_date.strip(), user["id"]),
        )
        return dict(conn.execute(f"SELECT {FIELDS} FROM records WHERE id=?", (cur.lastrowid,)).fetchone())


@app.put("/api/records/{rid}")
def update_record(rid: int, body: RecordIn, user=Depends(auth.current_user)):
    with db.db() as conn:
        if not conn.execute("SELECT 1 FROM records WHERE id=?", (rid,)).fetchone():
            raise HTTPException(404, "记录不存在")
        conn.execute(
            """UPDATE records SET vehicle_no=?, symptom=?, cause=?, action=?, owner=?, status=?, remark=?,
               report_date=?, updated_at=datetime('now','localtime') WHERE id=?""",
            (body.vehicle_no.strip(), body.symptom.strip(), body.cause.strip(), body.action.strip(),
             body.owner.strip(), body.status, body.remark.strip(), body.report_date.strip(), rid),
        )
        return dict(conn.execute(f"SELECT {FIELDS} FROM records WHERE id=?", (rid,)).fetchone())


@app.delete("/api/records/{rid}")
def delete_record(rid: int, user=Depends(auth.current_user)):
    with db.db() as conn:
        cur = conn.execute("DELETE FROM records WHERE id=?", (rid,))
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
    return {"ok": True}


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(os.path.join(STATIC, "index.html"))


app.mount("/static", StaticFiles(directory=STATIC), name="static")
