"""0.6.7 回归（0.6.9 起仅保留连接稳定性部分）：快速失败重试/换号与代理热更新。

0.6.9 已回滚 0.6.7 的“更像官方 CLI”指纹伪装（SDK 指纹头、会话 id 对齐、
X-Private-Data 按账号类型），本文件只覆盖连接层重试、换号与共享客户端代理重建。
"""
from __future__ import annotations

import asyncio
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from workbuddy_one import upstream
from workbuddy_one.config import config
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