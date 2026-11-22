import json
import os

from .db import db

SEED_FILE = os.path.join(os.path.dirname(__file__), "..", "seed", "records.json")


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
