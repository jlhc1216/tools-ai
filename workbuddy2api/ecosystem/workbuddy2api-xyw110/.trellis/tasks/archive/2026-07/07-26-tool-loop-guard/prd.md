# PRD: 工具循环调用防护与输出加固

## 背景
运行中发现：当调用方以 OpenAI Agent 风格每轮回传完整消息历史（含 `assistant.tool_calls` 与 `tool` 结果）时，本代理在 `translate.ts:41` 把 `tool`/`function` 角色消息过滤掉，导致上游 CodeBuddy（其 `CodeBuddyMessage.role` 仅支持 `system|user|assistant`，见 `types/codebuddy.ts:25`）永远收不到工具结果 → 同一工具被反复调用，形成死循环；同时 `chat.ts` 输出阶段 `reply.raw.write(sse)` 缺少背压与断连保护，长文本输出时易因 `EPIPE`/broken pipe 让进程崩溃；现有 `logger.ts` 仅基础 pino，无工具调用链与中止前上下文，难以排障。

用户确认：先规划再实施；并选择**同时保留 tool 消息回传**（根因修复）。

## 目标
1. **工具循环防护**：基于入站消息历史统计 `assistant` 工具调用轮数 / 递归深度，超阈值安全中断并返回友好提示（不崩溃、不让客户端无限重试）。
2. **输出阶段加固**：流式写出时处理背压与客户端断连，并对超长输出做安全截断/收尾，避免进程崩溃。
3. **结构化链路日志**：记录每次请求的工具调用链（名称/参数/id 序列）、循环阻断事件、以及对话中止前的上下文快照（角色序列、工具名、末段内容），便于调试。

## 范围
- 新增 `services/tool-guard.ts`：纯函数，分析消息历史并返回是否阻断及原因/指标。
- 修改 `translate.ts`：新增 `preserveToolMessages` 模式，将 `tool`/`function` 消息转换为上游可消费的 `user` 文本，保留 `assistant.tool_calls` 以维持连续性。
- 修改 `chat.ts`：转发前调用 guard；加固流式输出阶段（write 错误/背压/断连、超长截断）；增加链路日志。
- 修改 `config.ts` + 环境变量：新增 chat 防护相关配置项。
- 修改 `logger.ts`：生产环境输出 JSON 日志文件（forensic），并提供 trace 子 logger。
- 新增测试：guard 单测 + translate tool 转换单测。

## 非目标
- 不实现服务端工具执行（proxy 不持有工具实现）。
- 不重构上游 CodeBuddy 协议。
- 不引入新的持久化存储。
- 不改动前端。

## 接口 / 配置变更
- 新增配置 `config.chat`：`preserveToolMessages`、`loopDetectionEnabled`、`maxToolRounds`、`maxRecursionDepth`、`maxToolCallsPerResponse`、`maxOutputChars`，均支持环境变量覆盖。
- **阻断时返回结构**（不返回 5xx，避免客户端重试放大循环）：
  - 流式 → 单条 `content` chunk（友好提示）+ `[DONE]`。
  - 非流式 → 标准 `chat.completion`（`content` 为提示，`finish_reason: "stop"`）。

## 验收标准
1. 单测：构造含 ≥ `maxToolRounds` 个 `assistant.tool_calls` 的历史 → guard 返回阻断；低于阈值 → 放行。
2. 单测：`translate` 在 `preserveToolMessages=true` 时，`tool`/`function` 消息被转为 `user` 文本且保留 `assistant.tool_calls`；`=false` 时行为同现状（丢弃）。
3. 集成（起服务）：向 `/v1/chat/completions` 发送含超限工具历史的请求 → 立即收到友好提示并完成（不挂起、不 5xx）。
4. 输出加固：模拟客户端中途断开，服务进程不崩溃；超长输出达到 `maxOutputChars` 后干净收尾（仍发 `[DONE]`）。
5. 日志：阻断事件与正常完成均打印结构化字段（`toolCallChain`、`metrics`、`contextSnapshot`）。
6. 后端 `tsc --noEmit` 通过；新增单测通过。
