# 设计：增强日月统计视图

## 数据流
记录路径不变：`chat.ts` → `recordUsage` / `recordFailure` → `bumpEntry` + `bumpDaily`。
仅扩展 `bumpDaily`，使其额外累加 `latencySumMs` / `latencyMaxMs` / `errorTypes`。

查询路径：
```
GET /admin/stats/usage?start=YYYY-MM-DD&end=YYYY-MM-DD
  → getDaily(range?)      # 从 daily Map 过滤（键字典序比较，含端点），升序
  → getMonthly(range?)    # 对 getDaily(range?) 按 date.slice(0,7) 聚合
  → 响应附加 monthly
```

## bumpDaily 扩展
```ts
if (patch.latencySumMs) existing.latencySumMs += patch.latencySumMs;
if (patch.latencyMaxMs)
  existing.latencyMaxMs = Math.max(existing.latencyMaxMs, patch.latencyMaxMs);
if (patch.errorTypes) merge into existing.errorTypes;
```
- `recordUsage` 补：`latencySumMs: latencyMs, latencyMaxMs: latencyMs`
- `recordFailure` 补：`latencySumMs: latencyMs, latencyMaxMs: latencyMs, errorTypes: { [errorType]: 1 }`

## 月度聚合算法
对过滤后的每日桶按 `YYYY-MM` 分组：
- `callCount / failCount / promptTokens / completionTokens / cost / latencySumMs` 求和
- `latencyMaxMs` 取最大值
- `errorTypes` 合并
- 平均延迟在展示层计算：`latencySumMs / (callCount + failCount)`

## 范围过滤
- `start` / `end` 缺省 ⇒ 不过滤。
- 仅当参数匹配 `^\d{4}-\d{2}-\d{2}$` 才使用，否则忽略该参数（防注入/格式错误）。
- 字符串比较：`daily` 键 `YYYY-MM-DD` 满足 `>= start && <= end`；`monthly` 由过滤后的 `daily` 派生，天然一致。

## 前端（Stats.vue）
- **顶部控制条**：`el-date-picker`(daterange，start/end) + 「按天 / 按月」`el-radio-group` + 刷新按钮。
- **汇总 tags**：根据当前视图（日/月）与所选范围，由前端从可见行派生区间汇总（避免改动后端 `summary` 全局语义）。
- **图表**：按天 → daily 序列（bar 调用量/失败量 + line 成本）；按月 → monthly 序列。
- **明细表**：
  - 按天：date / 成功 / 失败 / 失败率 / token / 成本 / 平均延迟
  - 按月：month / 成功 / 失败 / 失败率 / token / 成本 / 平均延迟 / 最大延迟
- **保留**底部「按 Key/模型」表格（`entries`）不变。

## 兼容性
- `normalizeDaily` 补 `latencySumMs=0, latencyMaxMs=0, errorTypes={}`。
- 旧数据月延迟显示为 0（可接受，属历史缺失）。

## 风险 / 回滚
- 月度聚合在每次请求时计算，数据量 ≤ 90 天，开销极小。
- 日期比较依赖本地时区 `YYYY-MM-DD`，与记录时一致。
- 仅新增字段与端点字段，不影响既有逻辑；回滚只需移除 `monthly` 字段与前端切换。
