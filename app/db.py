import os
import sqlite3
from contextlib import contextmanager

DB_PATH = os.environ.get("FAE_DB", os.path.join(os.path.dirname(__file__), "..", "data", "fae.db"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname TEXT UNIQUE NOT NULL,
  pin_hash TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  wx_openid TEXT UNIQUE,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT DEFAULT (datetime('now','localtime')),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seq INTEGER,
  vehicle_no TEXT DEFAULT '',
  symptom TEXT NOT NULL,
  cause TEXT DEFAULT '',
  action TEXT DEFAULT '',
  owner TEXT DEFAULT '',
  expected_owner TEXT DEFAULT '',
  status TEXT DEFAULT '已记录',
  remark TEXT DEFAULT '',
  reporter TEXT DEFAULT '',
  report_date TEXT DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_records_vehicle ON records(vehicle_no);
CREATE INDEX IF NOT EXISTS idx_records_status ON records(status);
CREATE TABLE IF NOT EXISTS record_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL,
  user_id INTEGER,
  user_name TEXT DEFAULT '',
  field TEXT NOT NULL,
  old_value TEXT DEFAULT '',
  new_value TEXT DEFAULT '',
  changed_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_changes_time ON record_changes(changed_at);
CREATE TABLE IF NOT EXISTS record_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_photos_rec ON record_photos(record_id);
"""

@contextmanager
def db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()

def init():
    with db() as conn:
        conn.executescript(SCHEMA)
        # 幂等迁移：老库补列；新增列时把存量用户视为已审批
        for stmt, after in (
            ("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'member'", None),
            ("ALTER TABLE users ADD COLUMN approved INTEGER DEFAULT 0", "UPDATE users SET approved=1"),
            ("ALTER TABLE users ADD COLUMN failed_attempts INTEGER DEFAULT 0", None),
            ("ALTER TABLE users ADD COLUMN locked_until TEXT", None),
            ("ALTER TABLE users ADD COLUMN disabled INTEGER DEFAULT 0", None),
            ("ALTER TABLE users ADD COLUMN intro TEXT DEFAULT ''", None),
            ("ALTER TABLE users ADD COLUMN alias TEXT DEFAULT ''", None),
            ("ALTER TABLE records ADD COLUMN expected_owner TEXT DEFAULT ''", None),
            ("ALTER TABLE records ADD COLUMN sale_status TEXT DEFAULT ''",
             "UPDATE records SET sale_status=CASE WHEN vehicle_no!='' THEN '总装' ELSE '已售' END"),
            ("ALTER TABLE records ADD COLUMN city TEXT DEFAULT ''",
             "UPDATE records SET city='重庆' WHERE sale_status='总装' AND city=''"),
            ("""CREATE TABLE IF NOT EXISTS device_tokens (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT DEFAULT (datetime('now','localtime')))""", None),
        ):
            try:
                conn.execute(stmt)
                if after:
                    conn.execute(after)
            except Exception:
                pass
