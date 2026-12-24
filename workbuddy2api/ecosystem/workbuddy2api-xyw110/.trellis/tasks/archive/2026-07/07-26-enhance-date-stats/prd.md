# PRD: 增强日月统计视图

## 背景
上一轮已实现全局汇总 + 每日趋势（`daily` 日桶，YYYY-MM-DD）。但缺少：
1. **月维度**聚合统计（目前只有日，没有月）。
2. **日维度明细汇总**（现有表格是按 `Key/模型` 分项，没有按日期行的日汇总）。
3. **日/月切换视图**（图表与表格只能看日，不能切到月）。
4. **时间范围筛选**（无法自选起止日期看某段区间）。

用户确认四者全做（Q1 A+B+C+D，Q2 A，Q3 B，Q4 A）。

## 目标
在现有 usage-stats 之上补齐：
- **月统计**：按月聚合（月总调用 / 失败 / 失败率 / token / 估算成本 / 平均延迟 / 最大延迟 / 错误类型）。
- **日统计增强**：提供按日期行的每日明细汇总表格。
- **日/月切换**：趋势图与表格支持「按天 / 按月」一键切换，图表+表格联动。
- **时间范围筛选**：支持自选起止日期（YYYY-MM-DD），日/月数据均按区间过滤。

## 范围
- **月数据来源**：由现有 `daily` 日桶**实时聚合**（月 = 日之和），不新增持久化存储（Q2 A）。
- **呈现**：现有趋势图顶部加「按天 / 按月」切换按钮，图表与表格联动（Q3 B）。
- **时间范围**：起止日期筛选，作用于日表与月表（Q4 A）。

## 非目标
- 不保存逐笔调用流水（C 方案不做）。
- 不引入独立的 `monthly` 持久化存储桶（B 方案不做）。
- 不做导出 / 下载 / 跨年对比等。

## 数据模型变更
- `DailyUsage` 扩展字段：`latencySumMs`、`latencyMaxMs`、`errorTypes`（向后兼容，旧文件缺字段补 0 / `{}`）。
- 新增 `MonthlyUsage`：`{ month: "YYYY-MM", callCount, failCount, promptTokens, completionTokens, cost, latencySumMs, latencyMaxMs, errorTypes }`。
- `UsageStatsResponse` 增加 `monthly: MonthlyUsage[]`；端点支持 query 参数 `start` / `end`（YYYY-MM-DD，含端点）。

## 验收标准
1. `GET /admin/stats/usage` 返回 `monthly` 数组，按月升序；其调用/失败/token/成本等于 `daily` 同日桶之和，延迟为日之和与日最大值。
2. 前端「按天 / 按月」切换后图表与表格数据切换，无报错。
3. 前端时间范围筛选（起止日期）生效：日表与月表仅含区间内数据；清空后恢复全部。
4. 现有全局汇总、按 `Key/模型` 表格、每日趋势图保持可用。
5. 旧 `usage-stats.json`（无 `latency/errorTypes` 字段）加载后不报错，缺失字段补 0 / `{}`。
6. `tsc --noEmit`（后端）与前端 `build` 通过。
