# 实施计划：每日 6 次全量自动签到

> 配套 `prd.md` 与 `design.md`。按顺序执行，每步完成后做对应校验，最后统一 review 与回滚准备。

## 执行步骤

- [ ] **1. 配置类型与默认值**（`backend/src/config.ts`）
  - `CheckinConfig`：删除 `hour`、`minute`；新增 `timesPerDay: number`。
  - `DEFAULT_CHECKIN`：改为 `{ enabled: false, timesPerDay: 6, runOnStartupIfMissed: true }`。
  - 保留 `loadConfig` 中 `{ ...DEFAULT_CHECKIN, ...fileConfig.checkin }` 展开（向后兼容旧字段）。

- [ ] **2. 运行时配置**（`backend/config.json`）
  - `checkin` 块由 `{ enabled, hour, minute, runOnStartupIfMissed }` 改为 `{ enabled: true, timesPerDay: 6, runOnStartupIfMissed: true }`。

- [ ] **3. 调度器重写**（`backend/src/services/scheduler.ts`）
  - 新增 `buildWindowTimes(n, from?)`：按 `design.md` 算法生成 6 个随机分散时刻。
  - 新增 `scheduleCheckinRounds(n)` 替换原 `scheduleNext(hour, minute)`。
  - `startScheduler`：从 `config.checkin` 读取 `timesPerDay`（默认 6），调用 `scheduleCheckinRounds`；保留 `runOnStartupIfMissed` 启动补跑。
  - `stopScheduler`：改用 `checkinTimer` 变量名。
  - `runCheckinTask` 的 `running` 重入守卫：**保留**。
  - 注意：`msUntilNext` 与排行榜调度**不要改动**。

- [ ] **4. 签到核心去跳过**（`backend/src/services/checkin.ts`）
  - `runCheckinCore`：删除 `if (data.today_checked_in) { ... 跳过 ... }` 整段。
  - 保留 `if (!data.active)` 守卫（活动未开启仍跳过，非漏签场景）。
  - `doDailyCheckin` 调用保持不变（始终发起）。
  - 在 catch 分支补充「已签」判定：若前置 `status.data.today_checked_in === true` 且签到接口报错，返回 `{ success: true, skipped: true, reason: "今日已签到(接口反馈)" }` 而非 `failed`（**需先确认上游 `daily-checkin` 已签响应形态**，见下方「实施前确认」）。
  - `runCheckinAll` / `runCheckin` / `runCheckinWithActive` / `tryRefresh`：**不改**。

- [ ] **5. 文档同步**（轻量）
  - `README.md` 配置示例的 `checkin` 块改为 `timesPerDay`；更新注释「签到配置目前仅在 config.json 中生效」无需改。

- [ ] **6. 类型检查与测试**
  - `cd backend && npx tsc --noEmit` 通过。
  - `cd backend && npm test`（重点 `test/checkin-all.unit.ts`）通过。

- [ ] **7. 运行验证**
  - 启动后端，观察日志：应出现「启动每日签到调度（随机分散 24h）」「下次签到计划已排定」及随后每窗口 6 轮的「定时签到任务开始/结束」。
  - 用 `POST /admin/checkin` 或 `backend/src/scripts/run-checkin-once.ts` 手动验证一次全量签到正常、历史写入正确。
  - （可选）临时把 `timesPerDay` 设为较小值（如 2）并缩短窗口做快速验证，验证后改回 6。

## 实施前确认（阻塞性）

- **上游 `daily-checkin` 在「已签到」时的精确响应**：
  - 若返回 `code === 0`（带"已签"标记或重复签到成功）→ 步骤 4 的 catch 分支可简化，直接走成功。
  - 若返回 `code !== 0` / 报错 → 必须依赖前置 `today_checked_in` 区分，按 `design.md` 第 3 节处理。
  - 确认方式：查看 `backend/logs` 中历史签到日志、或临时用活跃凭证连点两次 `doDailyCheckin` 观察第二次返回。

## 校验命令

```bash
cd backend
npx tsc --noEmit
npm test
# 运行验证（开发模式，观察日志）
npm run dev
```

## Review Gates

- [ ] 配置改动无 `hour`/`minute` 残留引用（grep `checkin.hour|checkin.minute|scheduleNext` 应为空或仅排行榜使用）。
- [ ] 6 轮日志时间点确在 24h 内分散、彼此间隔较均匀。
- [ ] 已签账户后续轮次不产生误报 `failed`（历史中记为成功/已签）。
- [ ] 真失败（断网 / 无效 token 且刷新失败）仍记为 `failed`。

## 回滚

- 单文件回滚即可恢复旧行为：将 `config.json` 改回 `{ enabled, hour:9, minute:5, runOnStartupIfMissed:true }`，`config.ts` 恢复 `hour`/`minute` 字段与 `DEFAULT_CHECKIN`，`scheduler.ts` 恢复 `scheduleNext(hour, minute)`，`checkin.ts` 恢复 `today_checked_in` 跳过段。
- 因三处改动相互关联，回滚时建议整体还原 `config.ts` / `config.json` / `scheduler.ts` / `checkin.ts` 四个文件到本任务前版本（git 可逐文件 checkout）。

## 备注（可选变体）

- 若要求严格对齐本地日历日（而非「启动 + 24h 窗口」）：将 `buildWindowTimes` 的基准由 `from` 改为 `new Date()` 的 `setHours(0,0,0,0)`，并跨天重新生成。当前采用窗口式更简单且已满足「分散 24h」。
