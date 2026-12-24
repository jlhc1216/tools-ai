# Tool-Call Guard & Output Hardening

> How the chat proxy prevents tool-call infinite loops and survives long / broken output.

---

## Overview

The chat route (`src/routes/chat.ts`) is a stateless OpenAI → CodeBuddy streaming proxy. Two production hazards are addressed here:

1. **Tool-call loops** — OpenAI-style agent clients replay the full message history each turn (including `assistant.tool_calls` and `tool` results). Because the upstream CodeBuddy API only accepts `system|user|assistant` roles (`src/types/codebuddy.ts`), tool results were previously dropped, so the model never saw results and re-invoked the same tool forever.
2. **Output-phase crashes** — `reply.raw.write(sse)` had no backpressure or disconnect handling; long output or a mid-stream client disconnect (EPIPE) could crash the process.

---

## Root-Cause Fix: Preserve Tool Messages

`openaiToCodeBuddy(req, maxTokens, { preserveToolMessages })` flattens tool exchanges into upstream-consumable text when `preserveToolMessages` is on (default `true`):

- `tool` / `function` message → `user` message:
  `[工具结果] tool_call_id=<id> name=<name>:\n<body>`
- `assistant` message with `tool_calls` → `assistant` message whose content appends:
  `\n[调用工具] name=<name> args=<args>`

This keeps the conversational continuity (the model sees what it called and the result) and breaks the loop at the source. When `preserveToolMessages` is `false`, the old behavior is restored (tool/function messages are filtered out).

---

## Loop Detection (stateless)

`src/services/tool-guard.ts` analyzes the inbound `messages` array (no server-side session state needed):

- `assistantToolCallCount` — number of prior tool rounds.
- `repeatedRunLength` — longest run of identical consecutive tool names (recursion-depth proxy).
- `evaluateGuard(req, cfg)` returns `{ allowed, code?, reason?, metrics }`.

Blocking thresholds (from `config.chat`):

| Config | Default | Blocks when |
|--------|---------|-------------|
| `maxToolRounds` | 12 | `assistantToolCallCount >= maxToolRounds` → `TOOL_LOOP_LIMIT` |
| `maxRecursionDepth` | 8 | `repeatedRunLength >= maxRecursionDepth` → `TOOL_RECURSION_DEPTH` |
| `loopDetectionEnabled` | true | master switch; when off, only logs |

On block, the route returns a **friendly message** (streaming: one content chunk + `[DONE]`; non-streaming: standard completion with `finish_reason: "stop"`). It does **not** return 5xx, to avoid the client retrying and amplifying the loop.

`chunksToOpenAIResponse(chunks, model, maxToolCallsPerResponse)` truncates an over-large single-response `tool_calls` list.

---

## Output-Phase Hardening

`createSafeWriter(raw, onAbort)` wraps `reply.raw`:

- `raw.on("error")` / `raw.on("close")` set `aborted` and call `onAbort` (logs `stream.aborted` with a context snapshot) — no process crash on EPIPE / client disconnect.
- Backpressure: when `write()` returns `false`, chunks are queued and flushed on `drain`, with a `MAX_PENDING` cap to bound memory.
- `maxOutputChars`: content deltas are counted; once exceeded, subsequent content is stripped (tool_calls / finish still forwarded) and a truncation notice chunk is appended before `[DONE]`.

---

## Config (`config.chat`)

All overridable via env vars:

| Field | Env | Default |
|-------|-----|---------|
| `preserveToolMessages` | `CHAT_PRESERVE_TOOL_MESSAGES` | `true` |
| `loopDetectionEnabled` | `CHAT_LOOP_DETECTION` | `true` |
| `maxToolRounds` | `CHAT_MAX_TOOL_ROUNDS` | `12` |
| `maxRecursionDepth` | `CHAT_MAX_RECURSION_DEPTH` | `8` |
| `maxToolCallsPerResponse` | `CHAT_MAX_TOOL_CALLS` | `16` |
| `maxOutputChars` | `CHAT_MAX_OUTPUT_CHARS` | `200000` |
