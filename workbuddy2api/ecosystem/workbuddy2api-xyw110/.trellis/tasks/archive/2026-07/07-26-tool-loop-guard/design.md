# 设计：工具循环调用防护与输出加固

## 整体数据流
```
入站 OpenAI 请求
  → (chat.ts) 生成 traceId，调用 tool-guard 分析 messages，判断是否阻断
      ├─ 阻断 → 直接返回友好提示（流式: content chunk+[DONE]; 非流式: completion）
      │          记录 tool.guard.blocked(code, reason, contextSnapshot)
      └─ 放行 → openaiToCodeBuddy(..., { preserveToolMessages })
                 → 转发上游，流式转写
                 → 输出阶段加固（背压 / 断连 / 超长截断）
                 → 完成时记录 tool.chain(finish_reason, contentLen, metrics)
```

关键洞察：OpenAI Agent 客户端每轮都回传**完整历史**，因此统计入站 `messages` 中的 `assistant.tool_calls` 数量即可无状态地检测循环，无需服务端保存会话状态，进程重启安全。

## 1. 工具历史分析（services/tool-guard.ts）
`analyzeToolHistory(messages: OpenAIMessage[])`
- 顺序遍历：
  - `role=assistant` 且含非空 `tool_calls` → `assistantToolCallCount++`，记录 `toolNames` 序列。
  - `role=tool` 或 `function` → `toolResultCount++`。
  - 统计连续相同工具名重复次数 `repeatedRunLength`（更严格的循环判定）。
- `depth = assistantToolCallCount`（每轮 assistant 工具调用近似一层递归深度）。

`evaluateGuard(req, cfg) -> { allowed, code?, reason?, truncate?, metrics }`
- `!cfg.loopDetectionEnabled` → `allowed=true`。
- `assistantToolCallCount >= cfg.maxToolRounds` → 阻断，`code="TOOL_LOOP_LIMIT"`。
- `repeatedRunLength >= cfg.maxRecursionDepth` → 阻断，`code="TOOL_RECURSION_DEPTH"`。
- 单响应工具数（聚合阶段）→ 若 `> cfg.maxToolCallsPerResponse` 设 `truncate=true`（在 `chunksToOpenAIResponse` 截断）。
- `metrics`：`{ assistantToolCallCount, toolResultCount, depth, repeatedRunLength, roles }` 供日志。

## 2. tool 消息保留转换（translate.ts）
`openaiToCodeBuddy(req, maxTokens, opts?: { preserveToolMessages?: boolean })`
- 新增 `opts.preserveToolMessages`（默认取 `config.chat.preserveToolMessages`）。
- message 映射：
  - `system`/`user`/`assistant`：保留；`assistant.content` 为 `null` → 置 `""`（CodeBuddy 要求 string）。
  - `tool` → 转 `user`：`content = "[工具结果] tool_call_id=${m.tool_call_id ?? '?'} name=${m.name ?? '?'}:\n${m.content ?? ''}"`。
  - `function`（legacy）→ 同上，`name` 取自 `m.name`。
- `tools`/`tool_choice` 透传不变。
- `preserveToolMessages=false` → 保持现状（过滤 `tool`/`function`）。
这样上游在上下文中看到工具结果 → 收敛不再无限重复；即便仍重复，guard 也会在阈值处安全中断。

## 3. 输出阶段加固（chat.ts）
改写 `doStreamRequest` 的 `onData/onEnd/onError`：
- 取得 `reply.raw`，注册一次性 `raw.on('error', ...)` 与 `raw.on('close', ...)`：捕获 `EPIPE`/`ERR_STREAM_PREMATURE_CLOSE`，记日志并置 `aborted=true`，停止后续写入（不冒泡到进程）。
- `safeWrite(sse)`：
  - `aborted` → 直接 return。
  - `try { const ok = raw.write(sse); if(!ok) enqueueToBackpressure(); } catch { aborted=true; log }`。
  - 背压：维护 `pendingChunks` 队列，`write` 返回 `false` 时入队，`raw.on('drain')` 时 flush（带上限保护，防内存暴涨）。
- 超长截断（`maxOutputChars`）：累加已转发 `content` 字符数；超过后停止转发新 `content`（仍转发 `tool_calls` 与 `finish`），结束前追加提示 chunk「（输出已达长度上限，已安全截断）」，随后发 `[DONE]`。

## 4. 结构化链路日志（logger.ts + chat.ts）
`logger.ts`：
- `NODE_ENV=production`：transport 改为 `pino/file` 写 `logs/app.log`（JSON 行），保留 forensic 日志；开发仍为 `pino-pretty`。
- 导出 `createTraceLogger(traceId) => logger.child({ traceId })`。

`chat.ts`：
- 入口生成 `traceId`（`randomUUID`），用 trace logger 记录：
  - `tool.guard`(metrics)：入站工具历史指标。
  - `tool.guard.blocked`(code, reason, contextSnapshot)：角色序列、工具名序列、末段 content 片段、最后若干条消息摘要。
  - `tool.chain`(toolCallChain)：由聚合 chunks 提取工具调用链（id/name/参数长度）。
  - `completion`(finish_reason, contentLen, chunkCount, metrics)。
  - `stream.error` / `stream.aborted`：断连/崩溃前上下文快照。
- `contextSnapshot(messages)` 工具函数：截取角色序列、最后 3 条 `role+工具名+content` 前 200 字。

## 5. 配置（config.ts + 环境变量）
`AppConfig.chat`：
```
preserveToolMessages: boolean   (def true)     // CHAT_PRESERVE_TOOL_MESSAGES
loopDetectionEnabled: boolean   (def true)     // CHAT_LOOP_DETECTION
maxToolRounds: number           (def 12)       // CHAT_MAX_TOOL_ROUNDS
maxRecursionDepth: number       (def 8)        // CHAT_MAX_RECURSION_DEPTH
maxToolCallsPerResponse: number (def 16)       // CHAT_MAX_TOOL_CALLS
maxOutputChars: number          (def 200000)   // CHAT_MAX_OUTPUT_CHARS
```
默认值在代码内，环境变量优先。

## 兼容性 / 回滚
- `preserveToolMessages` 默认 `true` 改变转发行为（之前丢弃 tool 消息）。原行为因上游不支持 tool 角色会导致循环，新行为更优；回滚只需设 `CHAT_PRESERVE_TOOL_MESSAGES=false`。
- `loopDetectionEnabled` 默认开；`CHAT_LOOP_DETECTION=false` 关闭（仅留日志）。
- `maxOutputChars` 仅软截断，不影响正常短回复。
- 全部为增量配置，无破坏性 API 变更；回滚 = 恢复配置/旧文件。

## 风险
- 把 `tool` 转为 `user` 文本会改变模型对工具结果的感知（无原生 `tool_call_id` 语义）。折中：文本中明确写入 `tool_call_id` 与 `name`，模型通常据此收敛。若后续验证上游支持原生 tool 角色，可升级为原样透传。
- 背压队列实现需小心，避免内存泄漏；采用 `drain` 触发 flush + 队列上限保护。
