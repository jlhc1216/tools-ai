# 执行计划：工具循环调用防护与输出加固

1. **config.ts**
   - 新增 `ChatGuardConfig` 接口（`preserveToolMessages` / `loopDetectionEnabled` / `maxToolRounds` / `maxRecursionDepth` / `maxToolCallsPerResponse` / `maxOutputChars`）。
   - `loadConfig` 读取 `config.chat` 并支持对应环境变量覆盖；`AppConfig` 增加 `chat` 字段与默认 `DEFAULT_CHAT`。

2. **utils/logger.ts**
   - `NODE_ENV=production`：`transport` 改为 `pino/file` 写 `logs/app.log`（JSON 行），保留 forensic 日志；开发仍为 `pino-pretty`。
   - 导出 `createTraceLogger(traceId)`：`logger.child({ traceId })`。

3. **services/tool-guard.ts（新）**
   - `analyzeToolHistory(messages)`：统计 `assistantToolCallCount` / `toolResultCount` / `repeatedRunLength` / `depth` / `roles`。
   - `evaluateGuard(req, cfg)`：返回 `{ allowed, code?, reason?, truncate?, metrics }`，实现 `TOOL_LOOP_LIMIT` 与 `TOOL_RECURSION_DEPTH` 两种阻断。
   - 纯函数，便于单测。

4. **services/translate.ts**
   - `openaiToCodeBuddy` 增加 `opts?: { preserveToolMessages?: boolean }`。
   - `tool`/`function` → `user` 文本转换；`assistant.content` 为 `null` → `""`；`preserveToolMessages=false` 时维持旧过滤行为。
   - 在 `chunksToOpenAIResponse` 中支持 `truncate` 截断（受 `maxToolCallsPerResponse` 约束）。

5. **routes/chat.ts**
   - 引入 `tool-guard`、`createTraceLogger`、`contextSnapshot`。
   - 请求入口：生成 `traceId`，调用 `evaluateGuard`；阻断即返回友好提示（流式 content chunk+[DONE]；非流式 completion，`finish_reason:"stop"`），记录 `tool.guard.blocked`。
   - `doStreamRequest` 输出阶段：`safeWrite` + 背压队列（`drain` flush + 上限）+ `raw.on('error'/'close')` 置 `aborted` + 超长截断（`maxOutputChars`）。
   - 完成 / 错误 / 阻断路径补结构化日志（`tool.guard`、`tool.chain`、`completion`、`stream.error`、`stream.aborted`）。

6. **测试**
   - `test/tool-guard.unit.ts`（tsx）：历史超限阻断、正常放行、重复模式、metrics 正确、`truncate` 判定。
   - `test/translate-tool.unit.ts`（tsx）：`preserveToolMessages` 开/关两种行为、`assistant.content=null` 处理。
   - `package.json` 加脚本：`guard:test`、`translate:test`。

7. **校验**
   - 后端 `npx tsc --noEmit`。
   - `npm run guard:test && npm run translate:test`。

8. **冒烟**
   - 起服务，发送含超限工具历史的 `/v1/chat/completions` 请求，确认立即返回友好提示并完成（不挂起、不 5xx）。
   - 模拟客户端中途断开（如中途关闭读取端），确认进程不崩。
   - 发送超长输出请求（或调小 `CHAT_MAX_OUTPUT_CHARS`），确认干净收尾仍发 `[DONE]`。

9. **更新 spec**
   - 同步 `.trellis/spec/backend` 相关条目（chat 防护、translate tool 转换、logger）。

10. **提交与归档**
   - `feat:` 提交；后续 `/trellis:finish-work` 归档。
