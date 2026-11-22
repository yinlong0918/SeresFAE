import json
import os

from .db import db

SEED_FILE = os.path.join(os.path.dirname(__file__), "..", "seed", "records.json")


PRESET_USERS = ["王偌涵", "张泽嘉", "张敬国", "李添正", "吴锦", "李顺", "尹龙", "测试1", "测试2"]
ADMINS = ["尹龙", "leon"]


def seed_users():
    """预置成员账号（未设PIN、已审批，首次点名字时自行设置PIN）。幂等。"""
    with db() as conn:
        existing = {r[0] for r in conn.execute("SELECT nickname FROM users")}
        for name in PRESET_USERS:
            if name not in existing:
                conn.execute("INSERT INTO users (nickname, pin_hash, approved) VALUES (?, '', 1)", (name,))
        for name in ADMINS:
            conn.execute("UPDATE users SET role='admin', approved=1 WHERE nickname=?", (name,))


def seed_if_empty():
    with db() as conn:
        if conn.execute("SELECT COUNT(*) FROM records").fetchone()[0] > 0:
            return 0
        with open(SEED_FILE, encoding="utf-8") as f:
            records = json.load(f)["records"]
        conn.executemany(
            """INSERT INTO records (seq, vehicle_no, symptom, cause, action, owner, status, remark, reporter, report_date)
               VALUES (:seq,:vehicle_no,:symptom,:cause,:action,:owner,:status,:remark,:reporter,:report_date)""",
            [{**{"seq": None}, **r} for r in records],
        )
        return len(records)


if __name__ == "__main__":
    from .db import init
    init()
    print(f"seeded {seed_if_empty()} records")
