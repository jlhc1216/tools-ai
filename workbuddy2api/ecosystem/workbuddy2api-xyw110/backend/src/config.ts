import { readFileSync } from "node:fs";
import { join } from "node:path";

interface ServerConfig {
  port: number;
  host: string;
}

interface LogConfig {
  level: string;
}

interface CodeBuddyConfig {
  baseUrl: string;
  domain: string;
}

interface CheckinConfig {
  enabled: boolean;
  /** 每日签到轮次（随机分散于 24h） */
  timesPerDay: number;
  runOnStartupIfMissed?: boolean;
}

/** 单个排行榜数据源配置 */
interface LeaderboardSourceConfig {
  /** 唯一名，primarySource 引用它 */
  name: string;
  /** 抓取 URL */
  url: string;
  /** 数据集类型：arena=竞技场排名（含 mu/rank）；spec=模型规格（含基准分/价格） */
  kind: "arena" | "spec";
  /** 是否启用该源（单源失败不影响其他源） */
  enabled: boolean;
}

interface LeaderboardConfig {
  /** 总开关，默认关闭，生产显式开启 */
  enabled: boolean;
  /** 每日定时小时（0-23） */
  hour: number;
  /** 每日定时分钟（0-59） */
  minute: number;
  /** 启动后若当日尚未跑则短延迟补跑 */
  runOnStartupIfMissed: boolean;
  /** 主源名（primarySource 必须匹配某个 source.name） */
  primarySource: string;
  /** 单源抓取超时（毫秒） */
  fetchTimeoutMs: number;
  /** 数据源列表 */
  sources: LeaderboardSourceConfig[];
}

interface UsageStatsConfig {
  /** 模型单价覆盖（元 / 1K token），key 为模型名；缺省回退内置默认值 */
  modelPrices?: Record<string, number>;
  /** 每日趋势保留天数，默认 90 */
  retentionDays?: number;
}

/** 聊天工具循环防护与输出加固配置 */
export interface ChatGuardConfig {
  /** 是否把 tool/function 消息转换后回传上游（根因修复，默认开） */
  preserveToolMessages: boolean;
  /** 是否启用循环检测（关闭则仅记录日志，不阻断） */
  loopDetectionEnabled: boolean;
  /** 入站 assistant 工具调用轮数上限，超过安全中断 */
  maxToolRounds: number;
  /** 连续相同工具调用次数上限（递归深度），超过安全中断 */
  maxRecursionDepth: number;
  /** 单响应 tool_calls 数量上限（聚合阶段截断） */
  maxToolCallsPerResponse: number;
  /** 流式输出 content 累计字符数上限，超过安全截断收尾 */
  maxOutputChars: number;
}

interface AppConfig {
  server: ServerConfig;
  log: LogConfig;
  codebuddy: CodeBuddyConfig;
  checkin: CheckinConfig;
  leaderboard: LeaderboardConfig;
  usageStats?: UsageStatsConfig;
  chat: ChatGuardConfig;
}

const DEFAULT_CHECKIN: CheckinConfig = {
  enabled: false,
  timesPerDay: 6,
  runOnStartupIfMissed: true,
};

const DEFAULT_LEADERBOARD: LeaderboardConfig = {
  enabled: false,
  hour: 3,
  minute: 0,
  runOnStartupIfMissed: true,
  primarySource: "llm-stats",
  fetchTimeoutMs: 15000,
  sources: [
    { name: "llm-stats", url: "https://llm-stats.com/leaderboards/llm-leaderboard", kind: "spec", enabled: true },
    { name: "artificial-analysis", url: "https://artificialanalysis.ai", kind: "spec", enabled: false },
    { name: "superclue", url: "https://www.superclueai.com", kind: "arena", enabled: false },
    { name: "lmarena", url: "https://arena.ai", kind: "arena", enabled: false },
    { name: "llmrank", url: "https://llmrank.top", kind: "arena", enabled: false },
  ],
};

/** 读取布尔型环境变量，未设置时回退 def */
function envBool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

/** 读取整型环境变量，未设置或非法时回退 def */
function envInt(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

const DEFAULT_CHAT: ChatGuardConfig = {
  preserveToolMessages: envBool("CHAT_PRESERVE_TOOL_MESSAGES", true),
  loopDetectionEnabled: envBool("CHAT_LOOP_DETECTION", true),
  maxToolRounds: envInt("CHAT_MAX_TOOL_ROUNDS", 12),
  maxRecursionDepth: envInt("CHAT_MAX_RECURSION_DEPTH", 8),
  maxToolCallsPerResponse: envInt("CHAT_MAX_TOOL_CALLS", 16),
  maxOutputChars: envInt("CHAT_MAX_OUTPUT_CHARS", 200_000),
};

function loadConfig(): AppConfig {
  const configPath = join(process.cwd(), "config.json");
  let fileConfig: Partial<AppConfig> = {};
  try {
    const raw = readFileSync(configPath, "utf-8");
    fileConfig = JSON.parse(raw) as Partial<AppConfig>;
  } catch {
    // config.json 缺失时使用默认值
  }
  // server 和 log 走环境变量（12-factor），config.json 仅保留业务配置
  const server: ServerConfig = {
    port: process.env.PORT ? Number(process.env.PORT) : 11434,
    host: process.env.HOST ?? "127.0.0.1",
  };
  const log: LogConfig = {
    level: process.env.LOG_LEVEL ?? "info",
  };
  return {
    server,
    log,
    codebuddy: fileConfig.codebuddy ?? {
      baseUrl: "https://copilot.tencent.com",
      domain: "www.codebuddy.cn",
    },
    checkin: { ...DEFAULT_CHECKIN, ...fileConfig.checkin },
    leaderboard: {
      ...DEFAULT_LEADERBOARD,
      ...fileConfig.leaderboard,
      sources: fileConfig.leaderboard?.sources ?? DEFAULT_LEADERBOARD.sources,
    },
    usageStats: fileConfig.usageStats,
    chat: { ...DEFAULT_CHAT, ...fileConfig.chat },
  };
}

export const config = loadConfig();
