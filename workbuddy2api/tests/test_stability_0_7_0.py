"""0.7.0 回归：上游 401 自动刷新重试、登录态失效分类与明确错误提示。

覆盖：
- 上游 401（含 APISIX HTML 401）归类为 session_dead，账号自动禁用；
- 401 后先强制刷新一次登录态并用新 token 重试一次，成功则请求恢复；
- refreshToken 也已吊销（刷新失败）时保留原 401，交给 session_dead 策略；
- 并发刷新去重：token 已被别的请求刷新时不再重复刷新；
- 对外错误映射：账号登录态失效返回 503 + account_session_expired，而非误导性 401。
"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from workbuddy_one.config import config
from workbuddy_one.credentials import CredentialManager
from workbuddy_one.gateway import inference
from workbuddy_one.gateway.errors import ErrKind, action_for, classify, public_error
from workbuddy_one.pool import AccountPool
from workbuddy_one.upstream import UpstreamError

HTML_401 = b"<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>"
FIRST = 'data: {"choices":[{"delta":{"content":"hi"}}]}'


async def _ok_stream():
    yield FIRST


class _Fake401Stream:
    """第一次用旧 token 打回 401，刷新后的新 token 返回正常首行。"""

    def __init__(self):
        self.calls: list[str] = []

    def __call__(self, headers, body):
        return self._stream(headers)

    async def _stream(self, headers):
        token = headers.get("Authorization", "")
        self.calls.append(token)
        if token == "Bearer old-token":
            raise UpstreamError(401, HTML_401)
        for line in (FIRST,):
            yield line


class _FakeMgr:
    domain = "www.codebuddy.cn"

    def __init__(self, *, can_refresh=True):
        self.token = "old-token"
        self.can_refresh = can_refresh
        self.refresh_calls = 0

    def get_headers(self):
        return {"Authorization": f"Bearer {self.token}"}

    def refresh_after_unauthorized(self, failed_access_token=None):
        self.refresh_calls += 1
        if not self.can_refresh:
            return False
        if failed_access_token and failed_access_token != self.token:
            return True
        self.token = "new-token"
        return True


class TestSessionDeadClassification(unittest.TestCase):
    def test_html_401_is_session_dead(self):
        self.assertIs(classify(401, HTML_401), ErrKind.SESSION_DEAD)

    def test_revoked_json_401_is_session_dead(self):
        raw = b'{"code":12153,"msg":"Session has been revoked, please login again"}'
        self.assertIs(classify(401, raw), ErrKind.SESSION_DEAD)

    def test_action_disables_account(self):
        act = action_for(ErrKind.SESSION_DEAD, HTML_401)
        self.assertTrue(act.disable)
        self.assertIn("401", act.reason)

    def test_public_error_is_503_with_clear_message(self):
        status, detail = public_error(401, HTML_401)
        self.assertEqual(status, 503)
        self.assertEqual(detail["error"]["type"], "account_session_expired")
        self.assertIn("重新扫码登录", detail["error"]["message"])

    def test_public_error_keeps_other_errors(self):
        status, detail = public_error(400, b'{"error":{"message":"bad","type":"bad_request"}}')
        self.assertEqual(status, 400)
        self.assertEqual(detail["error"]["message"], "bad")


class TestRefreshAfterUnauthorized(unittest.TestCase):
    def test_concurrent_refresh_is_deduplicated(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "a.info"
            p.write_text(json.dumps({
                "auth": {"accessToken": "old-token", "refreshToken": "r", "expiresAt": 9999999999999},
                "account": {"uid": "u1"},
            }))
            mgr = CredentialManager(p)
            mgr.get_headers()  # 加载到内存
            calls = []

            def fake_refresh():
                calls.append(1)
                mgr._cached["auth"]["accessToken"] = "new-token"

            mgr._refresh = fake_refresh
            self.assertTrue(mgr.refresh_after_unauthorized("old-token"))
            # 第二个并发请求拿的仍是旧 token，但内存里已被刷新过 → 不再重复刷新
            self.assertTrue(mgr.refresh_after_unauthorized("old-token"))
            self.assertEqual(len(calls), 1)

    def test_refresh_failure_returns_false(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "a.info"
            p.write_text(json.dumps({
                "auth": {"accessToken": "old-token", "refreshToken": "r", "expiresAt": 9999999999999},
                "account": {"uid": "u1"},
            }))
            mgr = CredentialManager(p)
            mgr.get_headers()
            mgr._refresh = lambda: (_ for _ in ()).throw(RuntimeError("refresh token revoked (http 401)"))
            self.assertFalse(mgr.refresh_after_unauthorized("old-token"))


class TestUpstream401Recovery(unittest.IsolatedAsyncioTestCase):
    async def test_401_refreshes_and_retries_once_with_new_token(self):
        pool = AccountPool({"u1": _FakeMgr()})
        account = pool.accounts[0]
        stream = _Fake401Stream()
        ctx = SimpleNamespace(pool=pool, models=None)
        with patch.object(config, "ratelimit", False), \
                patch.object(config, "desensitize", False), \
                patch.object(inference, "stream_upstream", stream):
            it, first = await inference.open_upstream_once(ctx, account, {"model": "m"})
        self.assertEqual(first, FIRST)
        await it.aclose()
        self.assertEqual(stream.calls, ["Bearer old-token", "Bearer new-token"])
        self.assertEqual(account.mgr.refresh_calls, 1)
        self.assertEqual(account.in_flight, 0)

    async def test_401_with_dead_refresh_token_disables_account(self):
        pool = AccountPool({"u1": _FakeMgr(can_refresh=False)})
        account = pool.accounts[0]
        stream = _Fake401Stream()
        ctx = SimpleNamespace(pool=pool, models=None, db=SimpleNamespace(set_account_state=lambda *a, **k: None))

        async def always_401(headers, body):
            stream.calls.append(headers.get("Authorization", ""))
            raise UpstreamError(401, HTML_401)
            yield  # pragma: no cover

        with patch.object(config, "ratelimit", False), \
                patch.object(config, "desensitize", False), \
                patch.object(inference, "stream_upstream", always_401):
            with self.assertRaises(UpstreamError) as cm:
                await inference.open_upstream(ctx, account, {"model": "m"})
        self.assertEqual(cm.exception.status_code, 401)
        self.assertEqual(account.mgr.refresh_calls, 1)
        self.assertEqual(stream.calls, ["Bearer old-token"])  # 刷新失败不重试
        self.assertIn("登录态失效", account.auto_disabled_reason)
        self.assertFalse(account.healthy(__import__("time").time()))
        self.assertEqual(account.in_flight, 0)
