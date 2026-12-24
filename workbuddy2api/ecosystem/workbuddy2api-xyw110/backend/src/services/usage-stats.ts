import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../utils/logger.js";
import { config } from "../config.js";
import type {
  UsageEntry,
  DailyUsage,
  MonthlyUsage,
  DateRange,
  UsageStatsSnapshot,
  UsageStatsSummary,
} from "../types/stats.js";

/** 数据文件路径，与 credential-store 共用 data 目录 */
const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");
const STATS_FILE = join(DATA_DIR, "usage-stats.json");

/** 持久化间隔（ms） */
const PERSIST_INTERVAL = 30_000;

/** 每日趋势默认保留天数 */
const DEFAULT_RETENTION_DAYS = 90;

/** 内存统计：分项（key = `${credentialId}:${model}`） */
const stats = new Map<string, UsageEntry>();

/** 内存统计：每日趋势（key = YYYY-MM-DD，所有凭证+模型合计） */
const daily = new Map<string, DailyUsage>();

/** 上次更新时间戳 */
let updatedAt = new Date().toISOString();

/** 定时器句柄 */
let persistTimer: ReturnType<typeof setInterval> | null = null;

// ========== Token 估算 ==========

/**
 * 启发式算法估算文本 token 数
 * - 中文字符（含 CJK 统一表意文字）：≈ 1 token / 1.8 字符
 * - 其他字符：≈ 1 token / 4 字符
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let chinese = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) {
      chinese++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(chinese / 1.8 + other / 4));
}

// ========== 成本（单价） ==========

/**
 * 内置默认单价（元 / 1K token），按模型名匹配；缺失回退 DEFAULT_PRICE。
 * 仅作粗略估算参考，需随模型定价更新。
 */
const DEFAULT_PRICE_PER_1K: Record<string, number> = {
  "glm-5.2": 0.01,
  "glm-5.1": 0.01,
  "glm-4.7": 0.005,
  "glm-4.6": 0.005,
  "deepseek-v3.2": 0.008,
  "deepseek-r1": 0.02,
  "claude-4-sonnet": 0.03,
  "claude-4-opus": 0.09,
  "gpt-5": 0.03,
  "gpt-5-mini": 0.008,
};

/** 缺省单价（元 / 1K token） */
const FALLBACK_PRICE_PER_1K = 0.01;

/** 取模型单价：config.usageStats.modelPrices 优先，否则内置默认，再否则兜底 */
export function getModelPrice(model: string): number {
  const override = config.usageStats?.modelPrices?.[model];
  if (typeof override === "number" && override >= 0) return override;
  return DEFAULT_PRICE_PER_1K[model] ?? FALLBACK_PRICE_PER_1K;
}

/** 估算成本（元）：总 token × 单价 / 1000 */
function calcCost(
  model: string,
  promptTokens: number,
  completionTokens: number
): number {
  const total = promptTokens + completionTokens;
  if (total <= 0) return 0;
  return Number(((total * getModelPrice(model)) / 1000).toFixed(6));
}

// ========== 时间工具 ==========

/** 本地时区 YYYY-MM-DD */
function todayKey(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ========== 内部累加 ==========

function emptyEntry(
  credentialId: string,
  credentialName: string,
  model: string
): UsageEntry {
  return {
    credentialId,
    credentialName,
    model,
    callCount: 0,
    failCount: 0,
    errorTypes: {},
    promptTokens: 0,
    completionTokens: 0,
    latencySumMs: 0,
    latencyMaxMs: 0,
    cost: 0,
  };
}

function bumpEntry(
  credentialId: string,
  credentialName: string,
  model: string,
  patch: Partial<UsageEntry>
): void {
  const key = `${credentialId}:${model}`;
  const existing = stats.get(key) ?? emptyEntry(credentialId, credentialName, model);
  if (patch.callCount) existing.callCount += patch.callCount;
  if (patch.failCount) existing.failCount += patch.failCount;
  if (patch.promptTokens) existing.promptTokens += patch.promptTokens;
  if (patch.completionTokens) existing.completionTokens += patch.completionTokens;
  if (patch.latencySumMs) existing.latencySumMs += patch.latencySumMs;
  if (patch.latencyMaxMs)
    existing.latencyMaxMs = Math.max(existing.latencyMaxMs, patch.latencyMaxMs);
  if (patch.cost) existing.cost = Number((existing.cost + patch.cost).toFixed(6));
  if (patch.errorTypes) {
    for (const [type, n] of Object.entries(patch.errorTypes)) {
      existing.errorTypes[type] = (existing.errorTypes[type] ?? 0) + n;
    }
  }
  existing.credentialName = credentialName; // 保持名称最新
  stats.set(key, existing);
}

function bumpDaily(dateKey: string, patch: Partial<DailyUsage>): void {
  const existing = daily.get(dateKey) ?? {
    date: dateKey,
    callCount: 0,
    failCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    cost: 0,
    latencySumMs: 0,
    latencyMaxMs: 0,
    errorTypes: {},
  };
  if (patch.callCount) existing.callCount += patch.callCount;
  if (patch.failCount) existing.failCount += patch.failCount;
  if (patch.promptTokens) existing.promptTokens += patch.promptTokens;
  if (patch.completionTokens) existing.completionTokens += patch.completionTokens;
  if (patch.cost) existing.cost = Number((existing.cost + patch.cost).toFixed(6));
  if (patch.latencySumMs) existing.latencySumMs += patch.latencySumMs;
  if (patch.latencyMaxMs)
    existing.latencyMaxMs = Math.max(existing.latencyMaxMs, patch.latencyMaxMs);
  if (patch.errorTypes) {
    for (const [type, n] of Object.entries(patch.errorTypes)) {
      existing.errorTypes[type] = (existing.errorTypes[type] ?? 0) + n;
    }
  }
  daily.set(dateKey, existing);
}

/** 滚动清理超过保留天数的每日桶 */
function pruneDaily(): void {
  const retention = config.usageStats?.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const cutoff = todayKey(
    new Date(Date.now() - retention * 24 * 60 * 60 * 1000)
  );
  for (const key of daily.keys()) {
    if (key < cutoff) daily.delete(key);
  }
}

// ========== 持久化 ==========

function ensureDataDir(): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function writeToFile(): void {
  try {
    ensureDataDir();
    pruneDaily();
    const entries: Record<string, UsageEntry> = {};
    for (const [key, entry] of stats.entries()) entries[key] = entry;
    const dailyOut: Record<string, DailyUsage> = {};
    for (const [key, d] of daily.entries()) dailyOut[key] = d;
    const snapshot: UsageStatsSnapshot = {
      entries,
      daily: dailyOut,
      updatedAt,
    };
    writeFileSync(STATS_FILE, JSON.stringify(snapshot, null, 2), "utf-8");
  } catch (err) {
    logger.error({ err }, "写入使用统计文件失败");
  }
}

// ========== 加载 ==========

export function loadStats(): void {
  try {
    if (!existsSync(STATS_FILE)) {
      logger.info("使用统计文件不存在，从零开始");
      return;
    }
    const raw = readFileSync(STATS_FILE, "utf-8");
    const snapshot = JSON.parse(raw) as Partial<UsageStatsSnapshot>;
    for (const [key, entry] of Object.entries(snapshot.entries ?? {})) {
      stats.set(key, normalizeEntry(entry));
    }
    for (const [key, d] of Object.entries(snapshot.daily ?? {})) {
      daily.set(key, normalizeDaily(d));
    }
    updatedAt = snapshot.updatedAt || new Date().toISOString();
    logger.info(
      { count: stats.size, days: daily.size, updatedAt },
      "使用统计已从文件恢复"
    );
  } catch (err) {
    logger.warn({ err }, "使用统计文件解析失败，从零开始");
  }
}

/** 旧文件缺字段按 0 补齐，保证向后兼容 */
function normalizeEntry(e: Partial<UsageEntry>): UsageEntry {
  return {
    credentialId: e.credentialId ?? "",
    credentialName: e.credentialName ?? "",
    model: e.model ?? "",
    callCount: e.callCount ?? 0,
    failCount: e.failCount ?? 0,
    errorTypes: e.errorTypes ?? {},
    promptTokens: e.promptTokens ?? 0,
    completionTokens: e.completionTokens ?? 0,
    latencySumMs: e.latencySumMs ?? 0,
    latencyMaxMs: e.latencyMaxMs ?? 0,
    cost: e.cost ?? 0,
  };
}

function normalizeDaily(d: Partial<DailyUsage>): DailyUsage {
  return {
    date: d.date ?? "",
    callCount: d.callCount ?? 0,
    failCount: d.failCount ?? 0,
    promptTokens: d.promptTokens ?? 0,
    completionTokens: d.completionTokens ?? 0,
    cost: d.cost ?? 0,
    latencySumMs: d.latencySumMs ?? 0,
    latencyMaxMs: d.latencyMaxMs ?? 0,
    errorTypes: d.errorTypes ?? {},
  };
}

// ========== 定时器 ==========

export function startPersistTimer(): void {
  if (persistTimer) return;
  persistTimer = setInterval(writeToFile, PERSIST_INTERVAL);
  logger.info({ interval: PERSIST_INTERVAL }, "使用统计定时持久化已启动");
}

export function stopPersistTimer(): void {
  if (persistTimer) {
    clearInterval(persistTimer);
    persistTimer = null;
    // 退出前最后一次写入
    writeToFile();
  }
}

// ========== 记录 ==========

/**
 * 记录一次成功的 AI 调用统计
 */
export function recordUsage(
  credentialId: string,
  credentialName: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
  latencyMs: number
): void {
  const cost = calcCost(model, promptTokens, completionTokens);
  bumpEntry(credentialId, credentialName, model, {
    callCount: 1,
    promptTokens,
    completionTokens,
    latencySumMs: latencyMs,
    latencyMaxMs: latencyMs,
    cost,
  });
  bumpDaily(todayKey(), {
    callCount: 1,
    promptTokens,
    completionTokens,
    cost,
    latencySumMs: latencyMs,
    latencyMaxMs: latencyMs,
  });
  updatedAt = new Date().toISOString();
}

/**
 * 记录一次失败的 AI 调用统计
 * @param errorType 错误归类（如 upstream-5xx / auth / timeout / unknown）
 * @param latencyMs 失败耗时（ms）
 * @param promptTokens 已估算的 prompt token（用于粗略成本，默认 0）
 */
export function recordFailure(
  credentialId: string,
  credentialName: string,
  model: string,
  errorType: string,
  latencyMs: number,
  promptTokens = 0
): void {
  const cost = calcCost(model, promptTokens, 0);
  bumpEntry(credentialId, credentialName, model, {
    failCount: 1,
    latencySumMs: latencyMs,
    latencyMaxMs: latencyMs,
    errorTypes: { [errorType]: 1 },
    cost,
  });
  bumpDaily(todayKey(), {
    failCount: 1,
    promptTokens,
    cost,
    latencySumMs: latencyMs,
    latencyMaxMs: latencyMs,
    errorTypes: { [errorType]: 1 },
  });
  updatedAt = new Date().toISOString();
}

// ========== 查询 ==========

/** 获取所有分项条目（数组，按 key 升序） */
export function getStats(): UsageEntry[] {
  return Array.from(stats.values()).sort((a, b) =>
    a.credentialId.localeCompare(b.credentialId) ||
    a.model.localeCompare(b.model)
  );
}

/** 获取每日趋势（按日期升序；可选 start/end 范围过滤，YYYY-MM-DD 含端点） */
export function getDaily(range?: DateRange): DailyUsage[] {
  let rows = Array.from(daily.values());
  if (range?.start || range?.end) {
    const { start, end } = range;
    rows = rows.filter(
      (d) => (!start || d.date >= start) && (!end || d.date <= end)
    );
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/** 按月聚合（由 daily 日桶派生，按月份升序；可选范围过滤） */
export function getMonthly(range?: DateRange): MonthlyUsage[] {
  const days = getDaily(range);
  const map = new Map<string, MonthlyUsage>();
  for (const d of days) {
    const month = d.date.slice(0, 7);
    const m =
      map.get(month) ??
      ({
        month,
        callCount: 0,
        failCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        cost: 0,
        latencySumMs: 0,
        latencyMaxMs: 0,
        errorTypes: {},
      } as MonthlyUsage);
    m.callCount += d.callCount;
    m.failCount += d.failCount;
    m.promptTokens += d.promptTokens;
    m.completionTokens += d.completionTokens;
    m.cost = Number((m.cost + d.cost).toFixed(6));
    m.latencySumMs += d.latencySumMs;
    m.latencyMaxMs = Math.max(m.latencyMaxMs, d.latencyMaxMs);
    for (const [type, n] of Object.entries(d.errorTypes)) {
      m.errorTypes[type] = (m.errorTypes[type] ?? 0) + n;
    }
    map.set(month, m);
  }
  return Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month));
}

/** 聚合汇总 */
export function getSummary(): UsageStatsSummary {
  let totalCalls = 0;
  let totalFails = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCost = 0;
  let latencySumMs = 0;
  for (const e of stats.values()) {
    totalCalls += e.callCount;
    totalFails += e.failCount;
    totalPromptTokens += e.promptTokens;
    totalCompletionTokens += e.completionTokens;
    totalCost = Number((totalCost + e.cost).toFixed(6));
    latencySumMs += e.latencySumMs;
  }
  const totalRequests = totalCalls + totalFails;
  return {
    totalCalls,
    totalFails,
    totalPromptTokens,
    totalCompletionTokens,
    totalCost,
    avgLatencyMs:
      totalRequests > 0 ? Math.round(latencySumMs / totalRequests) : 0,
  };
}
