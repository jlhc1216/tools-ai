"""0.6.6 性能优化回归：SQLite 同步级别、HTTP 连接保活、Chat SSE 单次解析。"""
from __future__ import annotations

import asyncio
import json

import pytest

from workbuddy_one import net, upstream
from workbuddy_one.db import Database
from workbuddy_one.gateway.sse import delta_parts, process_chat_sse, sanitize_chat_sse


# ---------------- SQLite ----------------

def test_db_wal_with_synchronous_normal(tmp_path):
    """WAL 模式下 synchronous=NORMAL（1）：每次 commit 不再 fsync 主库，写入微秒级。"""
    db = Database(str(tmp_path / "perf.db"))
    try:
        assert db._conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert db._conn.execute("PRAGMA synchronous").fetchone()[0] == 1  # NORMAL
    finally:
        db._conn.close()


def test_log_usage_writes_still_visible_immediately(tmp_path):
    """synchronous=NORMAL 只影响断电持久性，不影响已提交数据的可见性/完整性。"""
    db = Database(str(tmp_path / "perf.db"))
    try:
        db.log_usage(model="m", protocol="chat", account_uid="u1", input_tokens=3,
                     output_tokens=4, status="ok", app_name="app")
        row = db._conn.execute("SELECT total_tokens, status FROM usage_logs ORDER BY id DESC LIMIT 1").fetchone()
        assert row["total_tokens"] == 7 and row["status"] == "ok"
    finally:
        db._conn.close()


# ---------------- HTTP keep-alive ----------------

def test_default_keepalive_expiry_is_60s():
    assert net.DEFAULT_LIMITS.keepalive_expiry == 60.0
    assert net.client_kwargs()["limits"].max_keepalive_connections == 16


def test_upstream_shared_client_keepalive_expiry_is_60s():
    """上游共享客户端必须显式给 keepalive_expiry（httpx 的默认只有 5 秒）。"""
    old = upstream._client
    upstream._client = None
    client = upstream._get_client()
    try:
        pool = client._transport._pool
        assert pool._keepalive_expiry == 60.0
        assert pool._max_keepalive_connections == 20
    finally:
        asyncio.run(client.aclose())
        upstream._client = old


# ---------------- Chat SSE 单次解析 ----------------

_LINES = [
    'data: {"choices":[{"delta":{"content":"hi","reasoning_content":""}}]}',
    'data: {"choices":[{"delta":{"content":"","reasoning_content":""}}]}',
    'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}',
    'data: {"choices":[{"delta":{"content":"","reasoning_content":""},"finish_reason":"stop"}],"usage":{"total_tokens":5}}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"ls","arguments":"{}"}}]}}]}',
    "data: [DONE]",
    "nonsense-line",
    "data: {bad json",
    'data: {"choices":[]}',
    'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"length"}]}',
]


@pytest.mark.parametrize("line", _LINES)
def test_process_chat_sse_matches_legacy_helpers(line):
    """热路径单次解析的结果必须与旧的两套函数（delta_parts / sanitize_chat_sse）逐字节一致。"""
    content, reasoning, clean, usage, finish = process_chat_sse(line)
    old_c, old_r = delta_parts(line)
    assert (content, reasoning, clean) == (old_c, old_r, sanitize_chat_sse(line))


def test_process_chat_sse_extracts_usage_and_finish_reason():
    c, r, clean, usage, finish = process_chat_sse(_LINES[3])
    assert usage == {"total_tokens": 5}
    assert finish == "stop"
    assert c == "" and r == ""
    assert json.loads(clean[5:])["choices"][0]["finish_reason"] == "stop"

    c, r, clean, usage, finish = process_chat_sse(_LINES[4])
    assert usage is None and finish is None
    assert "tool_call:ls" in c and "{}" in c


def test_process_chat_sse_parses_json_only_once(monkeypatch):
    """回归：每行只做一次 json.loads（此前分别被路由 / delta_parts / sanitize 解析 3 次）。"""
    calls = {"n": 0}
    real_loads = json.loads

    def counting_loads(*a, **kw):
        calls["n"] += 1
        return real_loads(*a, **kw)

    monkeypatch.setattr("workbuddy_one.gateway.sse.json.loads", counting_loads)
    process_chat_sse(_LINES[0])
    assert calls["n"] == 1