import { logger } from "../utils/logger.js";
import { config } from "../config.js";
import { runCheckinAll } from "./checkin.js";
import { runLeaderboard, loadAlias } from "./leaderboard/index.js";

let timer: NodeJS.Timeout | null = null;
let running = false;

/** 计算距下次本地 hour:minute 的毫秒数；若今日该时刻已过则排到次日 */
export function msUntilNext(
  hour: number,
  minute: number,
  from = new Date()
): number {
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - from.getTime();
}

async function runCheckinTask(): Promise<void> {
  if (running) {
    logger.warn("上一次签到任务仍在执行，跳过本轮");
    return;
  }
  running = true;
  try {
    logger.info("定时签到任务开始（全部账户）");
    const result = await runCheckinAll("scheduled");
    logger.info(
      { ...result.summary },
      "定时签到任务结束"
    );
  } catch (err) {
    logger.error({ err }, "定时签到任务异常");
  } finally {
    running = false;
  }
}

/** 生成接下来 24h 内 n 个随机但分散的触发时刻（绝对 ms，升序）。
 *  将 24h 均分为 n 个桶，每桶内随机取一个时刻，保证必然分散、不扎堆。 */
function buildWindowTimes(n: number, from = Date.now()): number[] {
  const span = 24 * 60 * 60 * 1000;
  const bucket = span / n;
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const jitter = Math.random() * bucket;
    times.push(from + i * bucket + jitter);
  }
  return times.sort((a, b) => a - b);
}

/** 按 timesPerDay 随机分散排程：每窗口 n 轮跑完后，自动开启下一个 24h 窗口。 */
function scheduleCheckinRounds(n: number): void {
  const times = buildWindowTimes(n);
  let idx = 0;
  const next = (): void => {
    if (idx >= times.length) {
      scheduleCheckinRounds(n);
      return;
    }
    const delay = Math.max(0, times[idx++] - Date.now());
    const nextAt = new Date(Date.now() + delay);
    logger.info(
      { nextAt: nextAt.toISOString(), delayMs: delay, remaining: times.length - idx + 1 },
      "下次签到计划已排定"
    );
    timer = setTimeout(async () => {
      await runCheckinTask();
      next();
    }, delay);
    // 避免 timer 阻止进程退出（PM2 场景通常不需要，但本地调试更友好）
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  };
  next();
}

export function startScheduler(): void {
  const checkin = config.checkin;
  if (!checkin?.enabled) {
    logger.info("每日签到调度未启用 (checkin.enabled=false)");
    return;
  }

  const timesPerDay = Math.max(1, checkin.timesPerDay ?? 6);
  logger.info({ timesPerDay }, "启动每日签到调度（随机分散 24h）");

  if (checkin.runOnStartupIfMissed) {
    // 启动后短延迟补跑一轮，随后进入随机分散窗口
    setTimeout(() => {
      void runCheckinTask();
    }, 3000);
  }

  scheduleCheckinRounds(timesPerDay);
}

export function stopScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
    logger.info("签到调度已停止");
  }
}

// ---- 排行榜每日筛选调度（复用签到调度模式） ----
let lbTimer: NodeJS.Timeout | null = null;
let lbRunning = false;

async function runLeaderboardTask(): Promise<void> {
  if (lbRunning) {
    logger.warn("上一次排行榜任务仍在执行，跳过本轮");
    return;
  }
  lbRunning = true;
  try {
    logger.info("定时排行榜筛选任务开始");
    const state = await runLeaderboard();
    logger.info(
      { selected: state.selectedModelId, tier: state.tier, usedSources: state.usedSources },
      "定时排行榜筛选任务结束"
    );
  } catch (err) {
    logger.error({ err }, "定时排行榜筛选任务异常");
  } finally {
    lbRunning = false;
  }
}

function lbAlreadyRanToday(): boolean {
  try {
    const state = loadAlias();
    if (!state?.updatedAt) return false;
    return state.updatedAt.slice(0, 10) === new Date().toISOString().slice(0, 10);
  } catch {
    return false;
  }
}

function scheduleLeaderboardNext(hour: number, minute: number): void {
  const delay = msUntilNext(hour, minute);
  const nextAt = new Date(Date.now() + delay);
  logger.info({ nextAt: nextAt.toISOString(), delayMs: delay }, "下次排行榜筛选计划已排定");

  lbTimer = setTimeout(async () => {
    await runLeaderboardTask();
    scheduleLeaderboardNext(hour, minute);
  }, delay);

  if (typeof lbTimer.unref === "function") {
    lbTimer.unref();
  }
}

export function startLeaderboardScheduler(): void {
  const lb = config.leaderboard;
  if (!lb?.enabled) {
    logger.info("每日排行榜调度未启用 (leaderboard.enabled=false)");
    return;
  }
  const hour = lb.hour ?? 3;
  const minute = lb.minute ?? 0;
  logger.info({ hour, minute }, "启动每日排行榜筛选调度");

  if (lb.runOnStartupIfMissed && !lbAlreadyRanToday()) {
    // 启动后短延迟补跑一次（当日尚未运行才跑）
    setTimeout(() => {
      void runLeaderboardTask();
    }, 5000);
  }

  scheduleLeaderboardNext(hour, minute);
}

export function stopLeaderboardScheduler(): void {
  if (lbTimer) {
    clearTimeout(lbTimer);
    lbTimer = null;
    logger.info("排行榜调度已停止");
  }
}
