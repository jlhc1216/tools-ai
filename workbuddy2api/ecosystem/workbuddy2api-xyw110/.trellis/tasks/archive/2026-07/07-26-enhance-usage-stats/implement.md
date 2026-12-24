# 增强调用统计 — 实施步骤

1. **types/stats.ts**：扩展 `UsageEntry`（failCount/errorTypes/latencySumMs/latencyMaxMs/cost）、
   新增 `DailyUsage`、升级 `UsageStatsSnapshot`/`UsageStatsResponse`。
2. **config.ts**：`Config` 增加可选 `usageStats?: { modelPrices?: Record<string, number>; retentionDays?: number }`；
   `DEFAULT_CONFIG` 增加占位。
3. **usage-stats.ts**：
   - 新增 `DEFAULT_PRICE_PER_1K` 价目表 + `getModelPrice(model)`（config 覆盖优先）。
   - `recordUsage(..., latencyMs)` 增加延迟与成本累加；`recordFailure(credentialId, credentialName, model, errorType, latencyMs)`。
   - 内部 `bumpDaily(dateKey, partial)` 维护 `daily` 聚合桶。
   - `todayKey()` 本地日期；`pruneDaily()` 保留最近 N 天。
   - 加载旧文件时补齐缺字段；写文件结构 `{entries, daily, updatedAt}`。
   - `getStats()` 返回数组；新增 `getDaily()`、`getSummary()`。
4. **chat.ts**：handler 记录 `startedAt`；成功 onEnd 调 `recordUsage(..., latencyMs)`；
   失败 onError 调 `recordFailure(..., errorType, latencyMs)`（SSE 与非 SSE 两条错误路径）。
5. **routes/admin/stats.ts**：返回 `{ entries, daily, summary, updatedAt }`。
6. **config.json**：可选 `usageStats.modelPrices` 示例。
7. **frontend/api/types.ts + api/stats.ts**：同步 `UsageEntry`/`UsageStatsResponse` 类型。
8. **Stats.vue**：新增列 + summary tag + ECharts 趋势图（调用量/失败量/成本）。
9. **校验**：`backend tsc --noEmit`；`frontend npm run build`。
10. 更新 `.trellis/spec/backend/usage-stats.md`（若已存在）后 commit。
