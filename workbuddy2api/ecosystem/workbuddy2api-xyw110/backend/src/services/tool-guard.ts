import type { OpenAIChatRequest, OpenAIMessage } from "../types/openai.js";
import type { ChatGuardConfig } from "../config.js";

/** 单次工具调用历史分析指标 */
export interface ToolHistoryMetrics {
  /** 入站消息中 assistant 含 tool_calls 的轮数（即已发生的工具调用轮数） */
  assistantToolCallCount: number;
  /** 入站消息中 tool/function 结果消息数 */
  toolResultCount: number;
  /** 连续相同工具名重复调用的最大长度（递归深度近似） */
  repeatedRunLength: number;
  /** 递归深度 ≈ assistantToolCallCount */
  depth: number;
  /** 角色序列（用于日志/快照） */
  roles: string[];
  /** 工具名调用序列 */
  toolNames: string[];
}

/**
 * 无状态分析入站消息历史：
 * OpenAI Agent 客户端每轮都回传完整历史，因此可直接从 messages 统计
 * assistant 工具调用轮数与连续重复模式，无需服务端保存会话状态。
 */
export function analyzeToolHistory(
  messages: OpenAIMessage[]
): ToolHistoryMetrics {
  let assistantToolCallCount = 0;
  let toolResultCount = 0;
  let repeatedRunLength = 0;
  let maxRunLength = 0;
  let prevToolName: string | null = null;
  const roles: string[] = [];
  const toolNames: string[] = [];

  for (const m of messages) {
    if (m.role === "user") {
      assistantToolCallCount = 0;
      toolResultCount = 0;
      repeatedRunLength = 0;
      maxRunLength = 0;
      prevToolName = null;
      roles.length = 0;
      toolNames.length = 0;
    }

    roles.push(m.role);

    if (m.role === "tool" || m.role === "function") {
      toolResultCount++;
      prevToolName = null; // 结果消息打断连续调用序列
      continue;
    }

    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      assistantToolCallCount += 1;
      for (const tc of m.tool_calls) {
        const name = tc.function?.name ?? "";
        toolNames.push(name);
        if (name && name === prevToolName) {
          repeatedRunLength += 1;
          maxRunLength = Math.max(maxRunLength, repeatedRunLength);
        } else {
          repeatedRunLength = name ? 1 : 0;
          maxRunLength = Math.max(maxRunLength, repeatedRunLength);
        }
        prevToolName = name || null;
      }
    } else {
      prevToolName = null;
    }
  }

  return {
    assistantToolCallCount,
    toolResultCount,
    repeatedRunLength: maxRunLength,
    depth: assistantToolCallCount,
    roles,
    toolNames,
  };
}

export type GuardCode = "TOOL_LOOP_LIMIT" | "TOOL_RECURSION_DEPTH";

export interface GuardResult {
  allowed: boolean;
  /** 阻断原因码（allowed=false 时存在） */
  code?: GuardCode;
  /** 面向调用方/日志的可读原因 */
  reason?: string;
  metrics: ToolHistoryMetrics;
}

/** 友好中断提示文本（不返回 5xx，避免客户端重试放大循环） */
export function buildBlockedMessage(
  code: GuardCode,
  metrics: ToolHistoryMetrics,
  cfg: ChatGuardConfig
): string {
  if (code === "TOOL_LOOP_LIMIT") {
    return (
      `已安全中断：检测到工具调用轮数达到上限（${metrics.assistantToolCallCount} 轮 ≥ ${cfg.maxToolRounds}）。` +
      `为避免无限循环，请检查工具定义或缩小任务范围后重试。`
    );
  }
  return (
    `已安全中断：检测到同一工具被连续重复调用（深度 ${metrics.repeatedRunLength} ≥ ${cfg.maxRecursionDepth}）。` +
    `可能存在逻辑死循环，请检查工具实现或输入后重试。`
  );
}

/**
 * 评估是否阻断本次请求（纯函数，便于单测）。
 * 单响应 tool_calls 截断在 translate.ts 聚合阶段单独处理，不在此处。
 */
export function evaluateGuard(
  req: OpenAIChatRequest,
  cfg: ChatGuardConfig
): GuardResult {
  const metrics = analyzeToolHistory(req.messages);

  if (!cfg.loopDetectionEnabled) {
    return { allowed: true, metrics };
  }

  if (metrics.assistantToolCallCount >= cfg.maxToolRounds) {
    return {
      allowed: false,
      code: "TOOL_LOOP_LIMIT",
      reason: `tool rounds ${metrics.assistantToolCallCount} >= ${cfg.maxToolRounds}`,
      metrics,
    };
  }

  if (metrics.repeatedRunLength >= cfg.maxRecursionDepth) {
    return {
      allowed: false,
      code: "TOOL_RECURSION_DEPTH",
      reason: `repeated run length ${metrics.repeatedRunLength} >= ${cfg.maxRecursionDepth}`,
      metrics,
    };
  }

  return { allowed: true, metrics };
}
