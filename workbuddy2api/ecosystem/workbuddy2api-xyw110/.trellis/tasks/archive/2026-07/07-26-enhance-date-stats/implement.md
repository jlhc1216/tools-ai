# 执行计划：增强日月统计视图

1. **types/stats.ts**
   - 扩展 `DailyUsage`：`latencySumMs`、`latencyMaxMs`、`errorTypes`。
   - 新增 `MonthlyUsage` 接口。
   - `UsageStatsResponse` 增加 `monthly: MonthlyUsage[]`。

2. **services/usage-stats.ts**
   - `bumpDaily` 累加 `latencySumMs / latencyMaxMs / errorTypes`；`recordUsage`、`recordFailure` 传入对应值。
   - `normalizeDaily` 补默认字段。
   - 新增 `getDaily(range?)` 范围过滤（保持无参兼容）；新增 `getMonthly(range?)` 由过滤后的 daily 聚合。

3. **routes/admin/stats.ts**
   - 解析 `start` / `end` query（正则校验格式），传参给 `getDaily` / `getMonthly`。
   - 响应附加 `monthly`。

4. **frontend/api/types.ts**
   - 同步 `DailyUsage`（新字段）、新增 `MonthlyUsage`、`UsageStatsResponse` 增加 `monthly`。

5. **frontend/api/stats.ts**
   - `fetchUsageStats` 支持传 `start` / `end` 参数。

6. **frontend/pages/Stats.vue**
   - 顶部加日期范围筛选 + 按天/按月切换。
   - 图表数据集随视图切换（daily / monthly）。
   - 新增日明细表 / 月明细表。
   - 汇总 tags 由可见行派生区间汇总。
   - 保留底部按 Key/模型 表格。

7. **校验**
   - 后端 `npx tsc --noEmit`
   - 前端 `npm run build`

8. **冒烟**
   - 起服务，`GET /admin/stats/usage` 验证 `monthly` 与 `start/end` 过滤。
   - 前端构建通过。

9. **更新 spec**
   - 同步 `.trellis/spec/backend/usage-stats.md`（月聚合 / 范围 / 字段扩展）。

10. **提交与归档**
    - `feat:` 提交；后续 `/trellis:finish-work` 归档。
