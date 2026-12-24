"""v9 回归：accounts.credits_expire_at 由 TEXT 改为 REAL，重启后管理端不再 500。

背景（上游 issue #2 / #3）：旧库该列声明为 TEXT，SQLite 亲和性把写入的浮点
时间戳存成字符串；运行中 scheduler 直接赋 float 所以正常，重启后从库恢复到
内存的是 str，`_days_to_expiry` 做 `str - float` 抛 TypeError，导致
/admin/overview、/admin/accounts、/admin/models 三个端点全部 500。
"""
import math
import random
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from workbuddy_one.db import Database, SCHEMA_VERSION
from workbuddy_one.pool import AccountPool


class TestCoerceTs(unittest.TestCase):
    def test_numeric_values(self):
        c = AccountPool._coerce_ts
        self.assertEqual(c(1798732799), 1798732799.0)
        self.assertIsInstance(c(1798732799), float)
        self.assertEqual(c(1798732799.0), 1798732799.0)
        self.assertEqual(c("1798732799.0"), 1798732799.0)
        self.assertEqual(c(" 1798732799.5 "), 1798732799.5)

    def test_dirty_values_become_none(self):
        c = AccountPool._coerce_ts
        for bad in (None, "", "   ", "abc", "nan", "inf", float("nan"),
                    float("inf"), float("-inf"), True, False, [], {}):
            self.assertIsNone(c(bad), f"{bad!r} 应归一为 None")

    def test_days_to_expiry_accepts_string_timestamp(self):
        pool = AccountPool({"cn": None})
        acc = pool.accounts[0]
        now = time.time()
        acc.credits_expire_at = str(now + 86400)  # 模拟旧库里读出来的 TEXT 值
        days = AccountPool._days_to_expiry(acc, now)
        self.assertAlmostEqual(days, 1.0, places=3)

    def test_days_to_expiry_dirty_is_inf(self):
        pool = AccountPool({"cn": None})
        acc = pool.accounts[0]
        acc.credits_expire_at = "not-a-number"
        self.assertEqual(AccountPool._days_to_expiry(acc, time.time()), float("inf"))

    def test_set_credits_normalizes_and_all_accounts_returns_float(self):
        pool = AccountPool({"cn": None})
        acc = pool.accounts[0]
        pool.set_credits(acc.uid, 100, 200, "1798732799.0")
        self.assertIsInstance(acc.credits_expire_at, float)
        rows = pool.all_accounts()
        row = next(r for r in rows if r["uid"] == acc.uid)
        self.assertIsInstance(row["credits_expire_at"], float)
        # _weight 走 _days_to_expiry，也不能抛 TypeError
        self.assertIsInstance(AccountPool._weight(acc, time.time()), float)


class TestV9Migration(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wb_v9_"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, True))

    def _v8_db(self, name):
        path = self.tmp / name
        c = sqlite3.connect(str(path))
        c.executescript("""
            CREATE TABLE accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE, nickname TEXT,
                enterprise_id TEXT, domain TEXT, auth_json TEXT,
                enabled INTEGER DEFAULT 1, disabled_reason TEXT DEFAULT '',
                priority INTEGER DEFAULT 0, credits_remaining REAL, credits_total REAL,
                credits_expire_at TEXT, last_used_at REAL, last_checkin_date TEXT,
                checkin_today INTEGER, checkin_active INTEGER, checkin_synced_at REAL,
                auto_disabled_reason TEXT DEFAULT '', failure_count INTEGER DEFAULT 0,
                cooldown_until REAL DEFAULT 0, created_at REAL, updated_at REAL);
            CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
        """)
        c.execute("PRAGMA user_version = 8")
        c.commit(); c.close()
        return str(path)

    def test_text_timestamp_migrates_to_real_and_dirty_to_null(self):
        path = self._v8_db("v8.db")
        c = sqlite3.connect(path)
        c.execute("INSERT INTO accounts (uid, nickname, credits_expire_at) VALUES (?,?,?)",
                  ("u1", "旧账号", "1798732799.0"))
        c.execute("INSERT INTO accounts (uid, nickname, credits_expire_at) VALUES (?,?,?)",
                  ("u2", "空串", ""))
        c.execute("INSERT INTO accounts (uid, nickname, credits_expire_at) VALUES (?,?,?)",
                  ("u3", "空白", "   "))
        c.execute("INSERT INTO accounts (uid, nickname, credits_expire_at) VALUES (?,?,?)",
                  ("u4", "非数值", "garbage"))
        c.execute("INSERT INTO accounts (uid, nickname, credits_expire_at) VALUES (?,?,NULL)",
                  ("u5", "空"))
        c.commit(); c.close()

        db = Database(path)
        self.addCleanup(db._conn.close)
        self.assertEqual(db._user_version(), SCHEMA_VERSION)
        self.assertGreaterEqual(SCHEMA_VERSION, 9)
        types = {r[1]: (r[2] or "").upper() for r in db._conn.execute("PRAGMA table_info(accounts)")}
        self.assertEqual(types["credits_expire_at"], "REAL")
        row = db.get_account("u1")
        self.assertIsInstance(row["credits_expire_at"], float)
        self.assertEqual(row["credits_expire_at"], 1798732799.0)
        self.assertEqual(row["nickname"], "旧账号")
        for uid in ("u2", "u3", "u4", "u5"):
            self.assertIsNone(db.get_account(uid)["credits_expire_at"], uid)
        # 迁移前自动备份存在
        baks = list((self.tmp / "backups").glob("v8.pre-migrate-v8-*.bak"))
        self.assertTrue(baks)
        # 再次打开（模拟重启）幂等，不再产生新备份
        n = len(list((self.tmp / "backups").glob("v8.pre-migrate-*")))
        db2 = Database(path)
        self.addCleanup(db2._conn.close)
        self.assertEqual(db2._user_version(), SCHEMA_VERSION)
        self.assertEqual(len(list((self.tmp / "backups").glob("v8.pre-migrate-*"))), n)
        # 重启恢复路径：pool.set_credits 接住库里的值 → 管理端点不再崩
        pool = AccountPool({"cn": None})
        acc = pool.accounts[0]
        pool.set_credits(acc.uid, row["credits_remaining"], row["credits_total"],
                         row["credits_expire_at"])
        self.assertIsInstance(acc.credits_expire_at, float)
        pool.all_accounts()

    def test_v1_tiny_accounts_table_still_migrates(self):
        """v1 极老库 accounts 只有 uid/nickname，连 id 都没有，也必须能升到 v9。"""
        path = self.tmp / "v1.db"
        c = sqlite3.connect(str(path))
        c.executescript("""
            CREATE TABLE accounts (uid TEXT UNIQUE, nickname TEXT);
            INSERT INTO accounts (uid, nickname) VALUES ('u-old', '旧账号');
        """)
        c.execute("PRAGMA user_version = 1")
        c.commit(); c.close()

        db = Database(str(path))
        self.addCleanup(db._conn.close)
        self.assertEqual(db._user_version(), SCHEMA_VERSION)
        types = {r[1]: (r[2] or "").upper() for r in db._conn.execute("PRAGMA table_info(accounts)")}
        self.assertEqual(types["credits_expire_at"], "REAL")
        row = db.get_account("u-old")
        self.assertEqual(row["nickname"], "旧账号")
        self.assertIsNone(row["credits_expire_at"])

    def test_fresh_db_uses_real(self):
        db = Database(str(self.tmp / "fresh.db"))
        self.addCleanup(db._conn.close)
        types = {r[1]: (r[2] or "").upper() for r in db._conn.execute("PRAGMA table_info(accounts)")}
        self.assertEqual(types["credits_expire_at"], "REAL")

    def test_timestamp_stored_as_real_type_in_sqlite(self):
        db = Database(str(self.tmp / "type.db"))
        self.addCleanup(db._conn.close)
        db._conn.execute("INSERT INTO accounts (uid, nickname) VALUES ('u1', 'n')")
        db._conn.commit()
        db.set_account_state("u1", credits_expire_at=1798732799.0)
        v, t = db._conn.execute(
            "SELECT credits_expire_at, typeof(credits_expire_at) FROM accounts WHERE uid='u1'"
        ).fetchone()
        self.assertEqual(t, "real")
        self.assertEqual(v, 1798732799.0)


class TestRateLimiterJitter(unittest.TestCase):
    def test_jitter_never_shortens_min_interval(self):
        from workbuddy_one.ratelimit import AsyncAccountRateLimiter
        import asyncio

        limiter = AsyncAccountRateLimiter(min_interval=1.5, jitter=0.3)
        # 第一次请求把 _last 置为 now（无需等待）
        asyncio.run(limiter.wait_if_needed())
        with patch("workbuddy_one.ratelimit.time.time", return_value=limiter._last + 1.0), \
             patch("workbuddy_one.ratelimit.random.uniform", return_value=0.0) as uni, \
             patch("workbuddy_one.ratelimit.asyncio.sleep") as slp:
            asyncio.run(limiter.wait_if_needed())
        # 只向上抖动：random.uniform(0, jitter)
        uni.assert_called_once_with(0, 0.3)
        self.assertGreaterEqual(slp.call_args[0][0], 0.1)


if __name__ == "__main__":
    unittest.main()
