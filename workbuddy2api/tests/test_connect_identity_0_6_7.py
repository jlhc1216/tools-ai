"""0.6.7 回归：连接层快速失败重试/换号、代理热更新、官方客户端指纹补齐。

覆盖：
- 连接层瞬时错误（ConnectError / RemoteProtocolError 等）在首字节前快速失败时，
  同账号换新连接重试一次；仍失败且有其它健康账号时换号；慢失败不原地重试；
- 原账号连接失败只记连败、不立刻冷却；open_upstream_once 记录 connect_elapsed；
- 共享 AsyncClient 在 PROXY 配置变化后重建；
- 聊天出站头对齐官方 CLI：OpenAI SDK 指纹、X-Agent-Purpose/Runtime、
  X-Conversation-ID 按 (账号, 会话) 稳定复用、X-Private-Data 按账号类型。
"""
from __future__ import annotations

import asyncio
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from workbuddy_one import identity, upstream
from workbuddy_one.config import config
from workbuddy_one.credentials import CredentialManager
from workbuddy_one.gateway import inference
from workbuddy_one.pool import AccountPool


FIRST = 'data: {"choices":[{"delta":{"content":"hi"}}]}'


async def _ok_stream(lines=(FIRST,)):
    for line in lines:
        yield line


def _err(cls, message: str, elapsed: float | None = None):
    e = cls(message)
    if elapsed is not None:
        e.connect_elapsed = elapsed
    return e


class _FakeResp:
    status_code = 200

    def __init__(self, sink: dict):
        self._sink = sink

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aiter_lines(self):
        yield "data: [DONE]"


class _FakeClient:
    def __init__(self, sink: dict):
        self._sink = sink

    def stream(self, method, url, headers=None, json=None):
        self._sink["headers"] = dict(headers or {})
        self._sink["url"] = url
        self._sink["json"] = json
        return _FakeResp(self._sink)


# ---------------- 官方客户端指纹 ----------------

def test_credentials_private_data_follows_account_type():
    """官方 CLI：个人账号 X-Private-Data=false，企业账号 true。"""
    mgr = CredentialManager(Path("unused.json"))
    auth = {"domain": "www.codebuddy.cn", "accessToken": "t"}
    personal = mgr._build_headers_from(auth, {"uid": "u1"})
    enterprise = mgr._build_headers_from(auth, {"uid": "u1", "enterpriseId": "e1"})
    assert personal["X-Private-Data"] == "false"
    assert enterprise["X-Private-Data"] == "true"


def test_conversation_id_is_dashed_uuid_shaped():
    cid = identity.conversation_id_for("u1", "sess")
    assert len(cid) == 36 and cid.count("-") == 4
    assert cid == identity.conversation_id_for("u1", "sess")
    assert cid != identity.conversation_id_for("u2", "sess")
    assert cid != identity.conversation_id_for("u1", "sess2")


class TestStreamUpstreamConversationIdentity(unittest.IsolatedAsyncioTestCase):
    async def _capture(self, headers: dict, body: dict) -> dict:
        sink: dict = {}
        with patch("workbuddy_one.upstream._get_client", lambda: _FakeClient(sink)):
            async for _ in upstream.stream_upstream(headers, body):
                pass
        return sink["headers"]

    async def test_same_chat_reuses_conversation_id_and_fresh_request_id(self):
        body = {"model": "m", "messages": [{"role": "user", "content": "hello world"}]}
        base = {"X-Domain": "www.codebuddy.cn", "Authorization": "Bearer t",
                "X-User-Id": "u1"}
        h1 = await self._capture(base, body)
        h2 = await self._capture(base, body)
        self.assertEqual(h1["X-Conversation-ID"], h2["X-Conversation-ID"])
        self.assertEqual(h1["X-Conversation-Request-ID"], h1["X-Conversation-ID"])
        self.assertNotEqual(h1["X-Request-ID"], h2["X-Request-ID"])
        self.assertEqual(h1["X-Conversation-Message-ID"], h1["X-Request-ID"])
        self.assertEqual(h1["X-Stainless-Lang"], "js")
        self.assertEqual(h1["X-Agent-Purpose"], "conversation")
        self.assertEqual(h1["Accept"], "application/json")


# ---------------- 连接层重试 / 换号 ----------------

class TestTransportRetry(unittest.IsolatedAsyncioTestCase):
    async def _open(self, ctx, account, body=None):
        return await inference.open_upstream(ctx, account, body or {"model": "m"})

    async def test_fast_transport_failure_retries_same_account_then_succeeds(self):
        pool = AccountPool({"a": None})
        a = pool.accounts[0]
        ctx = SimpleNamespace(pool=pool, models=None)
        attempts = AsyncMock(side_effect=[
            _err(httpx.RemoteProtocolError, "server closed idle connection", 0.01),
            (_ok_stream(), FIRST),
        ])
        with patch.object(config, "desensitize", False), \
                patch.object(inference, "open_upstream_once", attempts), \
                patch.object(inference, "TRANSPORT_RETRY_DELAY", 0.0):
            it, first, used = await self._open(ctx, a)
        self.assertIs(used, a)
        self.assertEqual(first, FIRST)
        self.assertEqual(attempts.await_count, 2)
        self.assertTrue(all(call.args[1] is a for call in attempts.await_args_list))
        self.assertEqual(a.fail_streak, 0)

    async def test_fast_failure_twice_rotates_and_does_not_cool_first(self):
        """同号重试仍失败 → 换其它健康号成功；原账号只记 1 次连败、不立刻冷却。"""
        pool = AccountPool({"a": None, "b": None})
        a, b = pool.accounts
        ctx = SimpleNamespace(pool=pool, models=None)
        attempts = AsyncMock(side_effect=[
            _err(httpx.ConnectError, "tls reset", 5.0),
            _err(httpx.ConnectError, "tls reset", 5.0),
            (_ok_stream(), FIRST),
        ])
        with patch.object(config, "desensitize", False), \
                patch.object(inference, "open_upstream_once", attempts), \
                patch.object(inference, "TRANSPORT_RETRY_DELAY", 0.0):
            it, first, used = await self._open(ctx, a)
        self.assertIs(used, b)
        self.assertEqual(attempts.await_count, 3)
        self.assertEqual(pool.accounts[0].fail_streak, 1)
        self.assertEqual(pool.accounts[0].cooldown_until, 0.0)
        self.assertEqual(pool.accounts[0].failure_count, 0)

    async def test_slow_transport_failure_skips_same_account_retry(self):
        """跑满 connect 超时（≥8s）说明链路确实不通：不原地重试。"""
        pool = AccountPool({"a": None})
        a = pool.accounts[0]
        ctx = SimpleNamespace(pool=pool, models=None)
        err = _err(httpx.ConnectTimeout, "connect timeout", inference.TRANSPORT_FAST_FAIL_SECONDS + 2.0)
        attempts = AsyncMock(side_effect=[err])
        with patch.object(config, "desensitize", False), \
                patch.object(inference, "open_upstream_once", attempts), \
                patch.object(inference, "TRANSPORT_RETRY_DELAY", 0.0):
            with self.assertRaises(httpx.ConnectTimeout) as cm:
                await self._open(ctx, a)
        self.assertIs(cm.exception, err)
        self.assertEqual(attempts.await_count, 1)

    async def test_deterministic_transport_error_not_retried_nor_rotated(self):
        pool = AccountPool({"a": None, "b": None})
        a = pool.accounts[0]
        ctx = SimpleNamespace(pool=pool, models=None)
        err = httpx.UnsupportedProtocol("bad scheme")
        attempts = AsyncMock(side_effect=[err])
        with patch.object(config, "desensitize", False), \
                patch.object(inference, "open_upstream_once", attempts):
            with self.assertRaises(httpx.UnsupportedProtocol):
                await self._open(ctx, a)
        self.assertEqual(attempts.await_count, 1)

    async def test_open_upstream_once_records_connect_elapsed(self):
        pool = AccountPool({"a": None})
        a = pool.accounts[0]
        a.capacity_limit = 1

        async def failing_stream(headers, body):
            raise httpx.ConnectError("boom")
            yield  # pragma: no cover

        with patch.object(config, "ratelimit", False), \
                patch.object(inference, "get_headers", return_value={}), \
                patch.object(inference, "stream_upstream", failing_stream):
            with self.assertRaises(httpx.ConnectError) as cm:
                await inference.open_upstream_once(SimpleNamespace(pool=pool), a, {})
        self.assertIsInstance(getattr(cm.exception, "connect_elapsed", None), float)
        self.assertGreaterEqual(cm.exception.connect_elapsed, 0.0)
        self.assertEqual(a.in_flight, 0)


# ---------------- 共享客户端 / 代理热更新 ----------------

def test_shared_client_rebuilds_when_proxy_setting_changes():
    saved = (upstream._client, upstream._client_proxy)
    upstream._client = None
    upstream._client_proxy = None
    created = []
    try:
        first = upstream._get_client()
        created.append(first)
        assert upstream._client_proxy == config.proxy_effective
        # 模拟 WebUI 里改过 PROXY：旧客户端的代理串与当前生效值不一致
        upstream._client_proxy = "http://old-proxy.invalid:1"
        second = upstream._get_client()
        created.append(second)
        assert second is not first
        assert upstream._client is second
        assert upstream._client_proxy == config.proxy_effective
    finally:
        upstream._client, upstream._client_proxy = saved
        for client in created:
            asyncio.run(client.aclose())