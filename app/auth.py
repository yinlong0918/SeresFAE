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
SESSION_DAYS = 30
_PBKDF2_ROUNDS = 60_000
_PEPPER = os.environ.get("FAE_PEPPER", "seres-fae-local")


def _hash_pin(pin: str, salt: str) -> str:
    dk = hashlib.pbkdf2_hmac("sha256", (pin + _PEPPER).encode(), bytes.fromhex(salt), _PBKDF2_ROUNDS)
    return dk.hex()


def register(nickname: str, pin: str, display_name: str = "") -> dict:
    nickname = nickname.strip()
    if not nickname or len(nickname) > 32:
        raise HTTPException(400, "昵称必填且不超过32字")
    if not re.fullmatch(r"\d{4,8}", pin):
        raise HTTPException(400, "PIN 需为 4-8 位数字")
    salt = secrets.token_hex(16)
    with db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users (nickname, pin_hash, display_name) VALUES (?,?,?)",
                (nickname, salt + ":" + _hash_pin(pin, salt), display_name.strip()),
            )
        except Exception:
            raise HTTPException(409, "该昵称已被注册")
        return {"id": cur.lastrowid, "nickname": nickname, "display_name": display_name.strip()}


def verify(nickname: str, pin: str) -> dict:
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE nickname=?", (nickname.strip(),)).fetchone()
    if not row:
        raise HTTPException(401, "昵称或 PIN 错误")
    salt, stored = row["pin_hash"].split(":", 1)
    if not hmac.compare_digest(_hash_pin(pin, salt), stored):
        raise HTTPException(401, "昵称或 PIN 错误")
    return {"id": row["id"], "nickname": row["nickname"], "display_name": row["display_name"]}


def issue_session(user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    expires = (datetime.now() + timedelta(days=SESSION_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
    with db() as conn:
        conn.execute("INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)", (token, user_id, expires))
    return token


def drop_session(token: str):
    with db() as conn:
        conn.execute("DELETE FROM sessions WHERE token=?", (token,))


def current_user(request: Request) -> dict:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(401, "未登录")
    with db() as conn:
        row = conn.execute(
            """SELECT u.id, u.nickname, u.display_name FROM sessions s
               JOIN users u ON u.id = s.user_id
               WHERE s.token=? AND s.expires_at > datetime('now','localtime')""",
            (token,),
        ).fetchone()
    if not row:
        raise HTTPException(401, "登录已过期")
    return dict(row)
