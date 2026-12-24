# 增强调用统计

## Goal

当前调用统计过于简单：仅按 `凭证ID:模型` 累计「成功调用次数」与「估算 token 数」，
缺时间维度、失败统计、延迟、成本，无法支撑趋势分析与排障。本任务将其增强为
**时间趋势 + 失败统计 + 延迟统计 + 成本估算** 四维统计，并配合前端表格 + 趋势图。

## 已确认范围（与用户逐题确认）

- **Q1 维度**：全选 A+B+C+D —— 时间趋势(按天) + 失败统计(次数+错误类型) + 延迟(平均/最大) + 成本估算
- **Q2 Token/成本**：保留估算 token，成本 = 估算 token × 模型单价（上游真实 token 返回 0）
- **Q3 前端**：表格保留 + 新增趋势图（ECharts 折线/柱状）
- **Q4 时间粒度**：按天聚合（每天一个桶）
- **Q5 单价来源**：内置默认价目表 + `config.json` 可覆盖（按模型名匹配）
- **Q6 保留时长**：最近 90 天，自动滚动清理

## Current State（已确认事实）

- `UsageEntry`：`credentialId` / `credentialName` / `model` / `callCount` / `promptTokens` / `completionTokens`
- 仅记录**成功完成**调用（`chat.ts` 仅在 SSE 与非 SSE 完成路径调用 `recordUsage`）
- token 为**估算值**（中文 ≈1/1.8 字，其他 ≈1/4 字）；上游 `translate.ts` 的 usage 硬编码为 0，无真实 token
- 无时间维度、失败计数、延迟、成本
- 持久化：每 30s 写 `data/usage-stats.json`，重启从文件恢复（单 Map）
- 前端 `Stats.vue`：单表格 + 总调用 / 总 token 两个 tag，无图表

## Requirements

1. 每项统计（凭证+模型）在保留 `callCount` 基础上新增：`failCount`、`errorTypes`（按错误类型计数）、
   `latencySumMs`/`latencyMaxMs`（用于算平均/最大延迟）、`cost`（估算成本，单位元）。
2. 新增**每日趋势**：按 `YYYY-MM-DD` 分桶记录 `callCount`/`failCount`/`promptTokens`/`completionTokens`/`cost`，
   总趋势聚合所有凭证+模型。
3. 失败的调用需在 `chat.ts` 错误路径补充统计（新增 `recordFailure` 或扩展 `recordUsage`）。
4. 延迟 = 请求开始到完成/失败的耗时（ms）。
5. 成本 = （`promptTokens` + `completionTokens`）× 模型单价 / 1000（元），单价来自价目表（内置默认 + config 覆盖）。
6. 持久化文件结构演进，旧文件向后兼容（缺字段按 0 处理）；保留最近 90 天每日桶，超出自动剔除。
7. API `GET /stats/usage` 返回新结构（entries + daily + summary + updatedAt）。
8. 前端：表格新增「失败次数 / 失败率 / 平均延迟 / 成本」列；新增趋势图（按天：调用量、失败量、成本折线/柱）。

## Acceptance Criteria

- [ ] `GET /stats/usage` 返回 entries（含失败/延迟/成本）、daily 趋势、summary 汇总
- [ ] 成功与失败调用都被统计；失败记录错误类型
- [ ] 延迟被记录且可算出平均/最大
- [ ] 成本按单价估算，config.json 可覆盖单价
- [ ] 仅保留最近 90 天每日桶
- [ ] 前端表格含新列 + 趋势图可渲染
- [ ] `npx tsc --noEmit` 通过；前端 `npm run build` 通过

## Notes

- 上游无真实 token，成本仅作粗略参考；价目表默认值需随模型更新（标注为估算）。
- 历史每日桶无法从旧累计数据回填，旧数据以「无趋势」形式保留分项累计。
