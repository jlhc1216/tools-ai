# 设计文档：每日 6 次全量自动签到

> 配套 `prd.md`。目标：将每日单次定时签到改为每天 6 次、随机分散于 24h 的全量签到，且每次不再因「今日已签到」预跳过，以冗余轮次兜底防漏签。

## 受影响文件

| 文件 | 改动 |
| --- | --- |
| `backend/src/config.ts` | `CheckinConfig` 去掉 `hour`/`minute`，新增 `timesPerDay`（默认 6）；默认值同步 |
| `backend/config.json` | `checkin` 块改为 `timesPerDay` |
| `backend/src/services/scheduler.ts` | 重写签到排程：从「单点 `hour:minute`」改为「按 `timesPerDay` 随机分散排程」 |
| `backend/src/services/checkin.ts` | `runCheckinCore` 去掉 `today_checked_in` 跳过闸门，改为始终发起签到；优雅处理「已签」响应 |
| `README.md` | 配置示例同步（轻量） |

> 排行榜调度（`scheduleLeaderboardNext` / `msUntilNext`）**不动**，`msUntilNext` 仍被排行榜复用，保留。

## 1. 配置 schema（`config.ts`）

```ts
interface CheckinConfig {
  enabled: boolean;
  timesPerDay: number;          // 每日签到轮次，默认 6
  runOnStartupIfMissed?: boolean; // 保留为可选额外兜底（见下）
}

const DEFAULT_CHECKIN: CheckinConfig = {
  enabled: false,
  timesPerDay: 6,
  runOnStartupIfMissed: true,
};
```

- 移除 `hour` / `minute`（不再有单一时刻）。
- `runOnStartupIfMissed`：因改为 6 次/天、首轮通常很快触发，该开关基本冗余；保留为「启动后立刻补跑一轮」的可选项，默认开，便于重启后快速兜底。
- 向后兼容：旧 `config.json` 含 `hour`/`minute` 时忽略即可（`{...DEFAULT, ...fileConfig.checkin}`，多出的字段不影响）。

## 2. 调度算法（`scheduler.ts`）

设计要点：将 24h 均分为 `n = timesPerDay` 个桶，每桶内随机取一个时刻，保证 6 个时刻**必然分散**、不扎堆；每个 24h 窗口结束后重新生成随机时刻。

```ts
/** 生成接下来 24h 内 n 个随机但分散的触发时刻（绝对 ms，升序） */
function buildWindowTimes(n: number, from = Date.now()): number[] {
  const span = 24 * 60 * 60 * 1000;
  const bucket = span / n;
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const jitter = Math.random() * bucket;       // 桶内随机
    times.push(from + i * bucket + jitter);
  }
  return times.sort((a, b) => a - b);
}

let checkinTimer: NodeJS.Timeout | null = null;

function scheduleCheckinRounds(n: number): void {
  const times = buildWindowTimes(n);
  let idx = 0;
  const next = () => {
    if (idx >= times.length) {
      // 本 24h 窗口 6 轮跑完，开启下一个窗口
      scheduleCheckinRounds(n);
      return;
    }
    const delay = Math.max(0, times[idx++] - Date.now());
    checkinTimer = setTimeout(async () => {
      await runCheckinTask();
      next();
    }, delay);
    checkinTimer.unref?.();
  };
  next();
}

export function startScheduler(): void {
  const checkin = config.checkin;
  if (!checkin?.enabled) { logger.info("每日签到调度未启用"); return; }
  const n = Math.max(1, checkin.timesPerDay ?? 6);
  logger.info({ timesPerDay: n }, "启动每日签到调度（随机分散 24h）");
  if (checkin.runOnStartupIfMissed) {
    setTimeout(() => void runCheckinTask(), 3000);
  }
  scheduleCheckinRounds(n);
}

export function stopScheduler(): void {
  if (checkinTimer) { clearTimeout(checkinTimer); checkinTimer = null; }
}
```

- `runCheckinTask` 内 `running` 重入守卫**保留**：若某轮执行过久、下一轮时刻已到，则跳过该轮（下一轮 4h 后在），避免重叠重复执行。
- 随机种子用 `Math.random()`，每次进程启动/每窗口重新生成，天然去重不扎堆。

## 3. 签到核心逻辑（`checkin.ts`）

去掉「今日已签到」闸门，但保留「活动未开启」守卫（活动都没开则无签到可签，强行调用只会产生无意义失败，不属于漏签场景）。始终发起 `doDailyCheckin`，并据响应区分「已签」与「真失败」。

```ts
async function runCheckinCore(credential, retried = false): Promise<CheckinResult> {
  const executedAt = new Date().toISOString();
  if (!hasAuth(credential)) { /* skipped: 无 token */ }

  try {
    const status = await getCheckinStatus(credential);
    const data = status.data;
    if (!data.active) {
      return { success: true, skipped: true, reason: "活动未开启", ... };
    }
    // 不再判断 today_checked_in，直接发起签到
    const checkin = await doDailyCheckin(credential);
    // 签到后复核状态（可选，用于 streak/credit 展示）
    ...
    return { success: true, skipped: false, reason: "签到成功", ... };
  } catch (err) {
    if (!retried && isAuthError(err)) { /* 刷新重试一次，同现有逻辑 */ }
    // 已签场景：上游查询曾显示 today_checked_in，但签到接口报错 → 视为已签成功
    // 通过前置 status.data.today_checked_in 判断（见下方说明）
    logger.error({ err }, "签到流程失败");
    return { success: false, skipped: false, reason: (err as Error).message, ... };
  }
}
```

**「已签」响应处理**：实施时需确认上游 `daily-checkin` 在「已签到」时的返回形态（见 `prd.md` 假设）。采用稳健策略——
- 签到前已通过 `getCheckinStatus` 拿到 `data.today_checked_in`；
- 若 `doDailyCheckin` 返回 `code === 0` → 成功；
- 若 `doDailyCheckin` 报错，且前置 `today_checked_in === true` → 记为 `success/skipped`（reason: "今日已签到(接口反馈)"），**不计 failed**；
- 若 `today_checked_in === false` 且签到报错 → 真实 `failed`。

> 若实施时确认上游对「已签」返回 `code === 0` 带特定标记（而非报错），则第一种分支直接覆盖，无需走 catch 判断。

## 4. 保留与不变

- `runCheckinAll` 的顺序遍历 + `allRunning` 并发守卫：保留，防止与手动「全部签到」按钮重叠。
- `runCheckinTask` 的 `running` 守卫：保留。
- 历史写入（`appendCheckinHistory`）：不变；每轮 6 次都会各自留痕，便于排查漏签。
- token 刷新重试（`tryRefresh` / `runCheckinCore` 递归）：不变。

## 5. 风险与边界

- **随机性非均匀边界**：`buildWindowTimes` 基于「进程启动时刻 + 24h 窗口」，不是日历日；满足「分散 24h」语义。若要求严格对齐本地 0 点日历日，可改为基于 `setHours(0,0,0,0)` 生成当日时刻（见 implement.md 备注）。
- **重叠跳过**：`running` 守卫可能让个别轮次被跳过（执行超过 4h 极罕见），由下一窗口兜底，可接受。
- **上游限流**：6 次/天 × 账户数，频率低，风险小；若上游有限流，错误会被记为 failed 并在历史中可见。
