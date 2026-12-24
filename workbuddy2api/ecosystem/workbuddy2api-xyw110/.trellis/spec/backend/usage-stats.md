# 调用统计（usage-stats）规范

## 职责

`services/usage-stats.ts` 负责统计每个 `凭证:模型` 的调用情况，并提供按天聚合的趋势。
数据持久化到 `data/usage-stats.json`，每 30s 落盘，启动从文件恢复。

## 数据模型

- `UsageEntry`（分项，key = `${credentialId}:${model}`）：
  `credentialId` / `credentialName` / `model` / `callCount`（成功） / `failCount`（失败）
  / `errorTypes`（`Record<string,number>`） / `promptTokens` / `completionTokens`（均为估算）
  / `latencySumMs` / `latencyMaxMs`（ms） / `cost`（元，累计）。
- `DailyUsage`（每日趋势，key = `YYYY-MM-DD`，所有凭证+模型合计）：
  `date` / `callCount` / `failCount` / `promptTokens` / `completionTokens` / `cost`
  / `latencySumMs` / `latencyMaxMs` / `errorTypes`。
- `MonthlyUsage`（按月聚合，由 `daily` 日桶派生，所有凭证+模型合计）：
  `month`（`YYYY-MM`） / `callCount` / `failCount` / `promptTokens` / `completionTokens`
  / `cost` / `latencySumMs` / `latencyMaxMs` / `errorTypes`。
  `monthly` **不持久化**，每次请求由 `getMonthly(range?)` 对 `getDaily(range?)` 按 `date.slice(0,7)` 聚合。

## 统计维度（确认范围）

- 时间趋势：按天分桶（本地时区 `todayKey()`）；可聚合为按月视图。
- 失败统计：失败次数 + 错误类型（auth / timeout / upstream-5xx / upstream-4xx / unknown）。
- 延迟：请求开始到完成/失败的耗时，记录累计与最大，可算平均（日桶与月聚合均保留）。
- 成本：估算 token × 模型单价 / 1000（元）。
- 范围筛选：`getDaily(range?)` / `getMonthly(range?)` 支持 `start`/`end`（`YYYY-MM-DD`，含端点）过滤。

## 成本（单价）

- `getModelPrice(model)`：优先 `config.usageStats.modelPrices[model]`，否则内置
  `DEFAULT_PRICE_PER_1K`，再否则 `FALLBACK_PRICE_PER_1K = 0.01`。
- 上游 `translate.ts` 的 usage 硬编码为 0，**无真实 token**，成本仅作粗略参考。

## 记录接口

- `recordUsage(credentialId, credentialName, model, promptTokens, completionTokens, latencyMs)`：成功路径。
- `recordFailure(credentialId, credentialName, model, errorType, latencyMs, promptTokens?)`：失败路径。
- 调用点在 `routes/chat.ts`：成功 onEnd / 失败 onError（SSE 与非 SSE 两条路径均覆盖），
  失败错误类型由 `classifyError(err)` 归类，`startedAt = Date.now()` 在 handler 内记录。

## 保留策略

- `pruneDaily()` 保留最近 `config.usageStats.retentionDays ?? 90` 天的每日桶，落盘前清理。
- 旧文件缺字段（failCount/errorTypes/latency/cost/daily）按 0/空补齐，向后兼容。

## API

- `GET /admin/stats/usage` 返回 `{ entries, daily, monthly, summary, updatedAt }`。
  `monthly` 由 `getMonthly(range?)` 聚合；`summary` 由 `getSummary()` 聚合
  （totalCalls/totalFails/totalPromptTokens/totalCompletionTokens/totalCost/avgLatencyMs）。
- 可选 query：`start` / `end`（`^\d{4}-\d{2}-\d{2}$` 才生效），作用于 `daily` 与 `monthly`。

## 前端

- `frontend/src/pages/Stats.vue`：表格含成功/失败/失败率/Token/平均延迟/成本列；
  顶部 summary tag；ECharts 趋势图（调用量柱状 + 失败量柱状 + 每日成本折线）。
- 类型定义见 `frontend/src/api/types.ts` 的 `UsageEntry` / `DailyUsage` /
  `UsageStatsSummary` / `UsageStatsResponse`。
