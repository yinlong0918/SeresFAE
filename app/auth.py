"""Pluggable auth layer.

Current provider: nickname + PIN (local, no WeChat credentials needed).
To upgrade to real WeChat OAuth later: implement a provider that exchanges
the `code` from WeChat 网页授权 for openid, look up / create the user by
wx_openid, then call issue_session() — the rest of the app stays unchanged.
"""
import hashlib
import hmac
import os
import re
import secrets
from datetime import datetime, timedelta

from fastapi import HTTPException, Request

from .db import db

SESSION_COOKIE = "fae_session"
SESSION_DAYS = 90
_PBKDF2_ROUNDS = 60_000
_PEPPER = os.environ.get("FAE_PEPPER", "seres-fae-local")


def _hash_pin(pin: str, salt: str) -> str:
    dk = hashlib.pbkdf2_hmac("sha256", (pin + _PEPPER).encode(), bytes.fromhex(salt), _PBKDF2_ROUNDS)
    return dk.hex()


def register(nickname: str, pin: str = "", display_name: str = "", intro: str = "") -> dict:
    nickname = nickname.strip()
    if not nickname or len(nickname) > 32:
        raise HTTPException(400, "昵称必填且不超过32字")
    if not re.fullmatch(r"\d{4,8}", pin or ""):
        raise HTTPException(400, "PIN 需为 4-8 位数字")
    intro = intro.strip()
    if not intro:
        raise HTTPException(400, "请简单说明你是谁（部门/岗位/姓名）")
    salt = secrets.token_hex(16)
    pin_hash = salt + ":" + _hash_pin(pin, salt)
    with db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users (nickname, pin_hash, display_name, intro) VALUES (?,?,?,?)",
                (nickname, pin_hash, display_name.strip(), intro),
            )
        except Exception:
            raise HTTPException(409, "该昵称已被注册")
        return {"id": cur.lastrowid, "nickname": nickname, "pending": True}


def _user_dict(row) -> dict:
    return {"id": row["id"], "nickname": row["nickname"], "display_name": row["display_name"],
            "role": row["role"] or "member", "alias": row["alias"] or ""}


MAX_ATTEMPTS = 5
LOCK_BASE_SECS = 60          # 第5次失败后锁60s，之后每次翻倍
LOCK_MAX_SECS = 86400


def _locked_msg(row) -> int:
    """剩余锁定时长（秒），0 = 未锁定。"""
    lu = row["locked_until"]
    if not lu:
        return 0
    try:
        remain = int((datetime.strptime(lu, "%Y-%m-%d %H:%M:%S") - datetime.now()).total_seconds())
    except Exception:
        return 0
    return max(0, remain)


def verify(nickname: str, pin: str) -> dict:
    status, msg = 401, "PIN 错误或未输入"
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE nickname=?", (nickname.strip(),)).fetchone()
        if not row and nickname.strip().isascii() and nickname.strip().isalpha():
            # 输入的是纯字母 → 按拼音首字母匹配；唯一命中即视为该人
            hits = [r["nickname"] for r in conn.execute("SELECT nickname FROM users").fetchall()
                    if name_initials(r["nickname"]) == nickname.strip().upper()]
            if len(hits) == 1:
                row = conn.execute("SELECT * FROM users WHERE nickname=?", (hits[0],)).fetchone()
            elif len(hits) > 1:
                raise HTTPException(400, "这个首字母对应多个人，请输入完整昵称")
        if not row:
            raise HTTPException(404, "没有这个人，请确认昵称或注册")
        if not row["approved"]:
            raise HTTPException(403, "账号还在等管理员审批")
        if row["disabled"]:
            raise HTTPException(403, "账号已被停用")
        remain = _locked_msg(row)
        if remain > 0:
            raise HTTPException(429, f"PIN错太多次，{remain}秒后再试")
        if not row["pin_hash"]:
            raise HTTPException(428, "NEED_PIN_SETUP")
        salt, stored = row["pin_hash"].split(":", 1)
        if pin and hmac.compare_digest(_hash_pin(pin, salt), stored):
            conn.execute("UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=?", (row["id"],))
            return _user_dict(row)
        attempts = (row["failed_attempts"] or 0) + 1
        if attempts >= MAX_ATTEMPTS:
            secs = min(LOCK_BASE_SECS * 2 ** (attempts - MAX_ATTEMPTS), LOCK_MAX_SECS)
            until = (datetime.now() + timedelta(seconds=secs)).strftime("%Y-%m-%d %H:%M:%S")
            conn.execute("UPDATE users SET failed_attempts=?, locked_until=? WHERE id=?", (attempts, until, row["id"]))
            status, msg = 429, f"已错{attempts}次，锁定{secs}秒"
        else:
            conn.execute("UPDATE users SET failed_attempts=? WHERE id=?", (attempts, row["id"]))
    raise HTTPException(status, msg)


def set_pin(nickname: str, pin: str) -> dict:
    """首次激活：给已预置的账号设置 PIN。"""
    if not re.fullmatch(r"\d{4,8}", pin or ""):
        raise HTTPException(400, "PIN 需为 4-8 位数字")
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE nickname=?", (nickname.strip(),)).fetchone()
        if not row:
            raise HTTPException(404, "没有这个人")
        if not row["approved"]:
            raise HTTPException(403, "账号还在等管理员审批")
        if row["disabled"]:
            raise HTTPException(403, "账号已被停用")
        if row["pin_hash"]:
            raise HTTPException(409, "已设置过PIN，直接登录")
        salt = secrets.token_hex(16)
        conn.execute("UPDATE users SET pin_hash=?, failed_attempts=0, locked_until=NULL WHERE id=?",
                     (salt + ":" + _hash_pin(pin, salt), row["id"]))
        return _user_dict(row)


def change_pin(user_id: int, old_pin: str, new_pin: str) -> None:
    """已登录用户改 PIN：已设过 PIN 的需先验旧 PIN。"""
    if not re.fullmatch(r"\d{4,8}", new_pin or ""):
        raise HTTPException(400, "新 PIN 需为 4-8 位数字")
    with db() as conn:
        row = conn.execute("SELECT pin_hash FROM users WHERE id=?", (user_id,)).fetchone()
        if not row:
            raise HTTPException(404, "没有这个人")
        if row["pin_hash"]:
            salt, stored = row["pin_hash"].split(":", 1)
            if not (old_pin and hmac.compare_digest(_hash_pin(old_pin, salt), stored)):
                raise HTTPException(401, "旧 PIN 不正确")
        salt = secrets.token_hex(16)
        conn.execute("UPDATE users SET pin_hash=?, failed_attempts=0, locked_until=NULL WHERE id=?",
                     (salt + ":" + _hash_pin(new_pin, salt), user_id))


# GB2312 一级汉字按拼音排序的分界字表：落在哪个区间就是哪个首字母
_GB_BOUNDS = "啊芭擦搭蛾发噶哈击喀垃妈拿哦啪期然撒塌挖昔压匝"
_GB_LETTERS = "ABCDEFGHJKLMNOPQRSTWXYZ"


# 二级汉字不在拼音序里查不准，遇到生僻名字按实际读音补这里
_GB_FIX = {"偌": "R"}


def _initial_char(ch: str) -> str:
    if ch in _GB_FIX:
        return _GB_FIX[ch]
    if ch.isascii():
        return ch.upper() if ch.isalnum() else ""
    try:
        cb = ch.encode("gbk")
    except UnicodeEncodeError:
        return ""
    if cb < "啊".encode("gbk"):
        return "#"
    for i in range(len(_GB_BOUNDS) - 1, -1, -1):
        if cb >= _GB_BOUNDS[i].encode("gbk"):
            return _GB_LETTERS[i]
    return "#"


def name_initials(name: str) -> str:
    """'王偌涵' -> 'WRH'：登录页只显示首字母，避免泄露全名。"""
    return "".join(_initial_char(c) for c in name.strip()) or "#"


def list_users() -> list:
    with db() as conn:
        rows = conn.execute("SELECT nickname, alias, pin_hash != '' AS has_pin, approved, disabled FROM users ORDER BY id").fetchall()
    return [{"nickname": r["nickname"], "initial": name_initials(r["nickname"]),
             "alias": r["alias"] or "",
             "has_pin": bool(r["has_pin"]), "approved": bool(r["approved"]),
             "disabled": bool(r["disabled"])} for r in rows]


def all_users() -> list:
    with db() as conn:
        rows = conn.execute("SELECT id, nickname, alias, role, approved, disabled, pin_hash != '' AS has_pin, created_at FROM users ORDER BY id").fetchall()
    return [{"id": r["id"], "nickname": r["nickname"], "role": r["role"] or "member",
             "alias": r["alias"] or "",
             "approved": bool(r["approved"]), "disabled": bool(r["disabled"]),
             "has_pin": bool(r["has_pin"]), "created_at": r["created_at"]} for r in rows]


def set_role(user_id: int, role: str) -> None:
    if role not in ("admin", "member"):
        raise HTTPException(400, "角色只能是 admin / member")
    with db() as conn:
        if role == "member":
            admins = conn.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND id != ?", (user_id,)).fetchone()[0]
            if admins == 0:
                raise HTTPException(400, "至少保留一个管理员")
        if conn.execute("UPDATE users SET role=? WHERE id=?", (role, user_id)).rowcount == 0:
            raise HTTPException(404, "用户不存在")


def _guard_admin_target(conn, user_id: int, actor_id: int):
    row = conn.execute("SELECT role FROM users WHERE id=?", (user_id,)).fetchone()
    if not row:
        raise HTTPException(404, "用户不存在")
    if user_id == actor_id:
        raise HTTPException(400, "不能操作自己的账号")
    if row["role"] == "admin":
        others = conn.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND id != ?", (user_id,)).fetchone()[0]
        if others == 0:
            raise HTTPException(400, "至少保留一个管理员")


def set_alias(user_id: int, alias: str) -> None:
    alias = (alias or "").strip()
    if len(alias) > 20:
        raise HTTPException(400, "别名最多20字")
    with db() as conn:
        conn.execute("UPDATE users SET alias=? WHERE id=?", (alias, user_id))


def set_disabled(user_id: int, disabled: bool, actor_id: int) -> None:
    with db() as conn:
        _guard_admin_target(conn, user_id, actor_id)
        conn.execute("UPDATE users SET disabled=? WHERE id=?", (1 if disabled else 0, user_id))
        if disabled:
            conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))


def delete_user(user_id: int, actor_id: int) -> None:
    """删除账号本身；记录里的名字是文本冗余存储，不受影响。"""
    with db() as conn:
        _guard_admin_target(conn, user_id, actor_id)
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM device_tokens WHERE user_id=?", (user_id,))
        conn.execute("UPDATE records SET created_by=NULL WHERE created_by=?", (user_id,))
        conn.execute("DELETE FROM users WHERE id=?", (user_id,))


def pending_users() -> list:
    with db() as conn:
        rows = conn.execute("SELECT id, nickname, intro, created_at FROM users WHERE approved=0 ORDER BY id").fetchall()
    return [dict(r) for r in rows]


def approve(user_id: int) -> bool:
    with db() as conn:
        return conn.execute("UPDATE users SET approved=1 WHERE id=?", (user_id,)).rowcount > 0


def reject(user_id: int) -> bool:
    with db() as conn:
        return conn.execute("DELETE FROM users WHERE id=? AND approved=0", (user_id,)).rowcount > 0


def issue_session(user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    expires = (datetime.now() + timedelta(days=SESSION_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
    with db() as conn:
        conn.execute("INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)", (token, user_id, expires))
    return token


def issue_device_token(user_id: int) -> str:
    """长期设备凭证：某台手机输过一次PIN后，本机以后可凭它免密换会话。"""
    token = secrets.token_urlsafe(32)
    with db() as conn:
        conn.execute("INSERT INTO device_tokens (token, user_id) VALUES (?,?)", (token, user_id))
    return token


def user_by_device_token(token: str) -> dict:
    with db() as conn:
        row = conn.execute(
            """SELECT u.id, u.nickname, u.display_name, u.role, u.alias, u.approved, u.disabled FROM device_tokens t
               JOIN users u ON u.id = t.user_id WHERE t.token=?""",
            (token,),
        ).fetchone()
    if not row:
        raise HTTPException(401, "设备凭证无效")
    if not row["approved"]:
        raise HTTPException(403, "账号还在等管理员审批")
    if row["disabled"]:
        raise HTTPException(403, "账号已被停用")
    return _user_dict(row)


def drop_session(token: str):
    with db() as conn:
        conn.execute("DELETE FROM sessions WHERE token=?", (token,))


def current_user(request: Request) -> dict:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(401, "未登录")
    with db() as conn:
        row = conn.execute(
            """SELECT u.id, u.nickname, u.display_name, u.role, u.alias FROM sessions s
               JOIN users u ON u.id = s.user_id
               WHERE s.token=? AND s.expires_at > datetime('now','localtime')""",
            (token,),
        ).fetchone()
    if not row:
        raise HTTPException(401, "登录已过期")
    return dict(row)


def admin_user(request: Request) -> dict:
    u = current_user(request)
    if u.get("role") != "admin":
        raise HTTPException(403, "需要管理员权限")
    return u
