# 项目完善计划

## Goal

防止自动签到漏签：将每日自动签到从「单次定时（默认 9:05）」改为「每天固定 6 次全量签到」，且每次运行不再因「今日已签到」等状态预跳过，以多次兜底确保当天所有账户都被签到。

## Background

当前机制（`backend/src/services/scheduler.ts` + `backend/src/services/checkin.ts`）：

- 调度器每日仅在 `checkin.hour:checkin.minute`（默认 9:05）触发一次 `runCheckinAll("scheduled")`，外加启动补跑一次。
- `runCheckinCore` 每次先调 `getCheckinStatus` 查询上游活动状态，**若 `data.today_checked_in === true` 则直接跳过本轮签到**（记为「今日已签到」）。
- 一旦当天的那一次运行被并发保护跳过（`running` 守卫）、进程当时未运行、或遇到瞬时错误且 token 刷新失败，当天再无补签机会 → 漏签。

结论：漏签根因是「每日只跑一次 + 任意一次失败/跳过即当天无兜底」，而非「今日已签到」那个幂等跳过本身。改为 6 次/天且每次全量发起，即可用冗余轮次兜底。

## Requirements

1. **每天固定 6 次全量签到**：每天对全部凭证（所有账户）各发起一次签到请求，共 6 轮；不再使用 `today_checked_in` 作为「是否发起签到」的闸门。
2. **时间随机且分散覆盖 24 小时**：6 个触发时刻随机生成，但必须分散到全天（例如把一天均分为 6 个 4 小时桶，每桶内随机取一个时刻），避免集中在同一时段。
3. **不预跳过**：每次运行对所有账户都实际发起签到请求；即使上游反馈「今日已签到」也照常发起（幂等由上游保证，请求均有反馈）。
4. **保留并发重入保护**：沿用 `running` 守卫，避免 6 次中两次重叠执行造成重复；但单次失败/被跳过不影响当天其余轮次兜底。
5. **失败可观测**：真实失败（网络错误、token 刷新失败且重试后仍失败）仍正确记为 `failed` 并写入历史，便于排查漏签。

## Design Assumptions（待确认/可调整）

- **状态查询用途调整**：仍可在签到前调 `getCheckinStatus` 用于记录 streak/credit 等信息，但**不再用它决定是否发起签到**。若希望彻底简化，也可去掉状态查询、直接每次调 `doDailyCheckin`（需另行确认上游「已签」响应形态）。
- **「已签」响应处理**：当 `doDailyCheckin` 返回 `code === 0` → 成功；若返回非 0 且状态查询显示 `today_checked_in === true`（上游认定已签）→ 记为成功/已签，**不产生误报 `failed`**；若状态显示未签且签到报错 → 真实失败。
- **配置改造**：`checkin` 配置以 `timesPerDay: 6` 取代单一 `hour`/`minute`（或保留 `hour`/`minute` 作为首跑基准）；保留 `enabled` 与 `runOnStartupIfMissed`（启动补跑可保留为额外兜底）。
- **调度改造**：将 `scheduleNext(hour, minute)` 改为「按当日 6 个随机时间点排程」，跨天后重新生成 6 个随机点。

## Acceptance Criteria

- [ ] 配置 `timesPerDay = 6` 后，后端日志在一天内出现 6 次「定时签到任务开始/结束」，且 6 个时刻分散在 24 小时内、彼此间隔较均匀（不扎堆）。
- [ ] 每次运行对**所有**凭证都发起签到请求；`today_checked_in === true` 的账户不再被整段跳过（仍会发起请求）。
- [ ] 已签到账户在后续轮次被再次调用签到时，结果记为成功/已签，不产生误报 `failed`。
- [ ] 真实失败（网络错误、token 刷新失败且重试后仍失败）仍正确记为 `failed` 并写入历史。
- [ ] 并发重入保护仍有效：同一时刻不会有两个全量签到重叠执行。
- [ ] 签到历史能区分每轮次执行时间/来源，便于排查是否漏签。

## Notes

- 本任务涉及「配置 schema + 调度器 + 签到核心逻辑」三处改动，属于中等复杂度任务；PRD 确认后建议补充 `design.md`（配置与调度算法细节）与 `implement.md`（执行步骤与回滚）。
- 上游 `daily-checkin` 在「已签到」时的精确响应形态需在实施时确认（见 Design Assumptions），以正确区分「已签」与「真失败」。
- Keep `prd.md` focused on requirements, constraints, and acceptance criteria.
- Lightweight tasks can remain PRD-only.
- For complex tasks, add `design.md` for technical design and `implement.md` for execution planning before `task.py start`.
