# 增强调用统计 — 设计

## 数据模型（`types/stats.ts`）

```ts
export interface UsageEntry {
  credentialId: string;
  credentialName: string;
  model: string;
  callCount: number;        // 成功调用
  failCount: number;        // 失败调用
  errorTypes: Record<string, number>; // 错误类型 -> 次数
  promptTokens: number;     // 估算（累计）
  completionTokens: number; // 估算（累计）
  latencySumMs: number;     // 延迟累计（用于平均）
  latencyMaxMs: number;     // 最大延迟
  cost: number;             // 估算成本（元，累计）
}

export interface DailyUsage {
  date: string;             // YYYY-MM-DD
  callCount: number;
  failCount: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

export interface UsageStatsSnapshot {
  entries: Record<string, UsageEntry>;     // key = `${credentialId}:${model}`
  daily: Record<string, DailyUsage>;        // key = YYYY-MM-DD（所有凭证+模型聚合）
  updatedAt: string;
}

export interface UsageStatsResponse {
  entries: UsageEntry[];
  daily: DailyUsage[];
  summary: {
    totalCalls: number;
    totalFails: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCost: number;
    avgLatencyMs: number;
  };
  updatedAt: string;
}
```

## 单价（成本）来源

- `usage-stats.ts` 内置 `DEFAULT_PRICE_PER_1K`（按模型名匹配，缺省回退到默认单价）。
- 新增 `getModelPrice(model)`：优先读 `config.usageStats?.modelPrices?.[model]`，否则用内置默认值。
- `config.json` 增加 `usageStats.modelPrices` 可选覆盖（如 `"glm-5.2": 0.01`）。

## 记录接口

- `recordUsage(credentialId, credentialName, model, promptTokens, completionTokens, latencyMs)`：
  成功路径调用；累加 callCount、tokens、latency、cost。
- `recordFailure(credentialId, credentialName, model, errorType, latencyMs)`：
  失败路径调用；累加 failCount、errorTypes[type]、latency、cost(按已估算 prompt 计？此处不计成本仅记失败)。

## 延迟测量（`chat.ts`）

- 在 handler 进入时记录 `const startedAt = Date.now()`。
- 成功 onEnd：传 `Date.now() - startedAt`。
- 失败 onError：传 `Date.now() - startedAt`。
- 失败 errorType：用 `err.message` 前 80 字符或归类（如 `upstream-5xx`/`auth`/`timeout`/`unknown`）。

## 每日趋势

- `recordUsage` / `recordFailure` 内取本地日期 `todayKey()`，对 `daily[key]` 累加。
- 持久化前 `pruneDaily(retentionDays=90)`：删除早于今天-90 天的桶。

## 持久化 & 向后兼容

- 旧 `usage-stats.json` 仅含 `entries`（无 failCount 等）：加载时缺字段按 0 补齐；无 `daily` 则保持空。
- 写文件结构升级为 `{ entries, daily, updatedAt }`。

## API（`routes/admin/stats.ts`）

- `GET /stats/usage` 返回 `{ entries(排序), daily(按日期升序), summary, updatedAt }`。
- summary 由 entries 聚合计算（totalCalls=ΣcallCount, totalFails=ΣfailCount, … avgLatencyMs=ΣlatencySumMs/Σ(callCount+failCount)）。

## 前端（`Stats.vue`）

- 表格新增列：失败次数、失败率(失败/(成功+失败))、平均延迟(ms)、成本(元)。
- 顶部 summary tag：总调用 / 总失败 / 总 token / 总成本 / 平均延迟。
- 趋势图：引入 `echarts`（已在 element-plus 项目，需确认依赖；若无则加 `echarts`）。
  - 折线图：按 `daily` 日期，y1=调用量(callCount)，y2=失败量(failCount)。
  - 柱状/折线：每日成本。
- API 类型 `fetchUsageStats` 返回结构需同步（`frontend/src/api/types.ts`、`api/stats.ts`）。

## 校验

- `cd backend && npx tsc --noEmit`
- `cd frontend && npm run build`
