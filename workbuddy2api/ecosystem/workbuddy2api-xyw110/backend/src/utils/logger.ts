import pino from "pino";
import { config } from "../config.js";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 日志 transport 配置：
 * - 开发环境：pino-pretty 彩色控制台，便于本地阅读。
 * - 生产环境：JSON 行写入 logs/app.log，保留 forensic 日志（工具调用链、阻断快照等），
 *   便于事后排障；同时保留 stdout（容器采集场景）。
 */
function buildTransport() {
  if (process.env.NODE_ENV !== "production") {
    return { target: "pino-pretty", options: { colorize: true } };
  }
  // 确保日志目录存在
  const logDir = join(process.cwd(), "logs");
  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true });
  }
  return {
    targets: [
      { target: "pino/file", options: { destination: join(logDir, "app.log") } },
      { target: "pino/file", options: { destination: 1 } }, // stdout
    ],
  };
}

export const logger = pino({
  level: config.log.level,
  transport: buildTransport(),
});

/**
 * 为单次请求创建带 traceId 的子 logger，用于串联链路日志
 * （工具调用链、循环阻断、断连前快照等）。
 */
export function createTraceLogger(traceId: string) {
  return logger.child({ traceId });
}
