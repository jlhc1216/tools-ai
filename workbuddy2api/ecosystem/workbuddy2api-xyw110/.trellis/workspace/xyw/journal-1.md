# Journal - xyw (Part 1)

> AI development session journal
> Started: 2026-07-18

---



## Session 1: 排行榜驱动的经济型模型别名与价格/基准分展示

**Date**: 2026-07-23
**Task**: 排行榜驱动的经济型模型别名与价格/基准分展示
**Branch**: `master`

### Summary

将排行榜主源从 llm-stats 首页切换为 /leaderboards/llm-leaderboard（spec 类型），重构 parse.ts 用标准 RSC 还原法从 initialData 提取规格+基准分并合成为归一化能力分；新增 leaderboard 服务（parse/map/select/store/fetch）、/admin/leaderboard 路由、model-catalog 与探查/验证脚本、单元测试；前端 Models 页新增能力指数与输入/输出价格列；.gitignore 忽略后端运行日志。后端 tsc 与 leaderboard 单测、前端 vue-tsc 均通过，真实出网端到端验证选中 hy3 并写入价格。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `4523b16` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 2: credentials 整库快照导出/导入备份闭环

**Date**: 2026-07-23
**Task**: credentials 整库快照导出/导入备份闭环
**Branch**: `master`

### Summary

为 Credentials 页面新增导出备份与导入备份闭环：credential-store 新增 getStore()/importStore()（按 id 合并去重、还原 activeId、仅记统计日志不打印明文）；admin/credentials 路由新增 GET /credentials/export（下载 credentials-backup.json）与 POST /credentials/import（multipart 快照合并，返回 added/updated/activeId），置于 /admin scope 下自动 admin-only；前端 api 新增 exportCredentials/importCredentials 与 ImportResult 类型，Credentials.vue 新增导出/导入备份按钮（保留原上传 JSON 单条添加）；新增 test/credentials.unit.ts round-trip 单测与 credentials:test 脚本。后端 tsc、单测与前端 vue-tsc 均通过。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `672cb4c` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 3: 模型动态拉取(UA修复/字段扩展)与 API Key 调用统计

**Date**: 2026-07-24
**Task**: 模型动态拉取(UA修复/字段扩展)与 API Key 调用统计
**Branch**: `master`

### Summary

实现两个功能：(1) API Key 调用统计面板——按 key+model 维度统计调用次数/token，H1 估算，JSON 当日持久化，GET /admin/stats/usage + 前端面板；(2) 模型列表动态拉取——从 /v3/config 抓取，经 Reqable 抓包定位到必须带 WorkBuddy UA 否则上游走精简分支只回 productFeatures，修复后返回 43 个模型，字段扩展(descriptionZh/maxAllowedSize/maxInputTokens/maxOutputTokens/supportsImages/supportsToolCall/supportsReasoning/isDefault/tags)并透出前后端，默认 max_tokens 按模型 maxOutputTokens 配置走。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `92a0617` | (see git log) |
| `3bbda51` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 4: 每日6次随机分散全量自动签到，防漏签

**Date**: 2026-07-26
**Task**: 每日6次随机分散全量自动签到，防漏签
**Branch**: `master`

### Summary

将每日单次定时签到(9:05)改为 timesPerDay=6、随机分散于24h的全量签到。CheckinConfig 以 timesPerDay 取代 hour/minute；scheduler 新增 buildWindowTimes(24h均分n桶随机) 与 scheduleCheckinRounds(每窗口n轮后自动续窗)；checkin 移除 today_checked_in 跳过闸门、始终发起签到，上游已签错误以 pre-check 兜底记为成功而非 failed。类型检查与单测通过，已同步更新 spec(checkin-scheduler.md) 与任务文档。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `86dcfc1` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 5: 增强调用统计（趋势/失败/延迟/成本）

**Date**: 2026-07-26
**Task**: 增强调用统计（趋势/失败/延迟/成本）
**Branch**: `master`

### Summary

实现 4 维调用统计：每日趋势、失败分类、延迟、估算成本（token 估算 x 模型单价）。后端 stats.ts/config.ts/chat.ts/admin/stats.ts 改造，前端 Stats.vue 接入 ECharts。tsc+build 通过，成功/失败双路径冒烟验证通过，config.json 已恢复，任务归档。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `c3229de` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 6: 增强日月统计视图（月聚合+日/月切换+范围筛选）

**Date**: 2026-07-26
**Task**: 增强日月统计视图（月聚合+日/月切换+范围筛选）
**Branch**: `master`

### Summary

在已有日趋势上补齐：月聚合(monthly 由 daily 实时派生，不新增存储)、日统计明细表、日/月切换(趋势图+表格联动)、起止日期范围筛选(后端 start/end)。DailyUsage 扩展 latency/errorTypes 字段以支撑月度延迟。前后端类型同步，Stats.vue 重写。tsc+build 通过；运行时冒烟验证月聚合数值与范围过滤均正确。临时种子数据已清理。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `8433697` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete


## Session 7: 工具循环调用防护与输出加固

**Date**: 2026-07-26
**Task**: 工具循环调用防护与输出加固
**Branch**: `master`

### Summary

在 chat 代理中新增无状态工具循环防护（tool-guard），基于入站消息历史统计工具调用轮数/递归深度，超限安全中断并返回友好提示（不返回5xx）；将 upstream 不支持的 tool/function 消息扁平化为可消费文本回传以打破死循环；输出阶段加固（断连/EPIPE 不崩溃、背压队列、超长截断收尾）；新增结构化链路日志（traceId、tool.guard/tool.guard.blocked/tool.chain/stream.aborted 含上下文快照）。已通过 tsc、单测（guard:test/translate:test）与端到端冒烟（阻断/正常/断连存活）验证。

### Main Changes

(Add details)

### Git Commits

| Hash | Message |
|------|---------|
| `cb5cc20` | (see git log) |

### Testing

- [OK] (Add test results)

### Status

[OK] **Completed**

### Next Steps

- None - task complete
