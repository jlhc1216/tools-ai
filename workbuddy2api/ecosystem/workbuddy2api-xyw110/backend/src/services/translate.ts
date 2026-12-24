import { randomUUID } from "node:crypto";
import type {
  OpenAIChatRequest,
  OpenAIChatChunk,
  OpenAIChatChunkChoice,
  OpenAIChatDelta,
  OpenAIMessage,
  OpenAIChatResponse,
} from "../types/openai.js";
import type {
  CodeBuddyChatRequest,
  CodeBuddySSEChunk,
  CodeBuddySSEChoice,
} from "../types/codebuddy.js";
import { getModels } from "./model-fetcher.js";

const CHAT_ID = "chatcmpl-" + randomUUID().slice(0, 8);

/** 默认 max_tokens 回退值。
 *  当用户/模型配置都未给出上限时使用（避免长回复被上游截断，finish_reason: "length"）。
 *  可用环境变量 CHAT_MAX_TOKENS 覆盖（如 16384）。 */
const DEFAULT_MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS ?? 32000);

/**
 * 解析模型默认 max_tokens：未显式指定时按上游模型配置 maxOutputTokens 走，
 * 缺失（或 <=0）再回退 fallback。
 */
function resolveDefaultMaxTokens(model: string, fallback: number): number {
  const m = getModels().find((x) => x.id === model);
  const cfg = m?.maxOutputTokens;
  return typeof cfg === "number" && cfg > 0 ? cfg : fallback;
}

/** OpenAI 请求 → CodeBuddy 原生请求 */
export function openaiToCodeBuddy(
  req: OpenAIChatRequest,
  maxTokens: number = DEFAULT_MAX_TOKENS,
  opts?: { preserveToolMessages?: boolean }
): CodeBuddyChatRequest {
  const preserveToolMessages = opts?.preserveToolMessages ?? false;

  const result: CodeBuddyChatRequest = {
    messages: req.messages
      // 关闭保留时，沿用旧行为：过滤掉上游不支持的 tool/function 消息
      .filter(
        (m) =>
          preserveToolMessages || (m.role !== "tool" && m.role !== "function")
      )
      .map((m) => {
        if (preserveToolMessages) {
          // 根因修复：将 tool/function 结果折叠为上游可消费的 user 文本，
          // 让模型在上下文中看到工具结果，从而打破「收不到结果→反复调用」的死循环。
          if (m.role === "tool" || m.role === "function") {
            const name = m.name ?? "?";
            const callId = (m as { tool_call_id?: string }).tool_call_id ?? "?";
            const body = typeof m.content === "string" ? m.content : "";
            return {
              role: "user" as const,
              content: `[工具结果] tool_call_id=${callId} name=${name}:\n${body}`,
            };
          }
          // assistant 的工具调用也扁平化为 assistant 文本内容，保留调用连续性
          if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
            const callText = m.tool_calls
              .map(
                (t) =>
                  `\n[调用工具] name=${t.function?.name ?? "?"} args=${
                    t.function?.arguments ?? "{}"
                  }`
              )
              .join("");
            return {
              role: "assistant" as const,
              content: (m.content ?? "") + callText,
            };
          }
        }
        // CodeBuddy 只支持 system/user/assistant
        return {
          role: m.role as "system" | "user" | "assistant",
          content: m.content ?? "",
        };
      }),
    model: req.model || "auto",
    // 上游强制 stream: true
    stream: true,
    // 未显式指定 max_tokens 时，按模型配置 maxOutputTokens 走（缺失回退默认值）
    max_tokens: req.max_tokens ?? resolveDefaultMaxTokens(req.model || "auto", maxTokens),
  };

  // 透传 tools 定义
  if (req.tools && req.tools.length > 0) {
    result.tools = req.tools.map((t) => ({
      type: "function" as const,
      function: {
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      },
    }));
  }

  // 透传 tool_choice
  if (req.tool_choice) {
    result.tool_choice = req.tool_choice;
  }

  return result;
}

/** 将 CodeBuddy SSE 单行 data 转为 OpenAI SSE chunk，无法解析返回 null */
export function codeBuddySSEToOpenAIChunk(
  dataLine: string,
  model: string,
  chunkIndex: number
): string | null {
  try {
    const raw: CodeBuddySSEChunk = JSON.parse(dataLine);
    const choice: CodeBuddySSEChoice | undefined = raw.choices?.[0];

    // 构建 delta — 同时处理 content 和 tool_calls
    const delta: OpenAIChatDelta = {};

    // 首个 chunk 携带 role
    if (chunkIndex === 0) {
      delta.role = "assistant";
    }

    // content delta
    if (choice?.delta?.content) {
      delta.content = choice.delta.content;
    }

    // tool_calls delta — 直接透传上游格式（index/id/type/function.name/function.arguments）
    if (choice?.delta?.tool_calls && choice.delta.tool_calls.length > 0) {
      delta.tool_calls = choice.delta.tool_calls.map((tc) => ({
        index: tc.index,
        id: tc.id,
        type: tc.type,
        function: {
          name: tc.function?.name,
          arguments: tc.function?.arguments,
        },
      }));
    }

    const chunk: OpenAIChatChunk = {
      id: CHAT_ID,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: raw.model || model,
      choices: [
        {
          index: choice?.index ?? 0,
          delta,
          finish_reason:
            (choice?.finish_reason as OpenAIChatChunkChoice["finish_reason"]) ||
            null,
        },
      ],
    };

    return `data: ${JSON.stringify(chunk)}\n\n`;
  } catch {
    return null;
  }
}

/** 生成 SSE 结束信号 */
export function createDoneSSE(): string {
  return "data: [DONE]\n\n";
}

/** 聚合所有流式 chunks 生成 OpenAI 完整响应 */
export function chunksToOpenAIResponse(
  chunks: OpenAIChatChunk[],
  model: string,
  maxToolCalls?: number
): OpenAIChatResponse {
  let content = "";
  let finishReason: OpenAIChatResponse["choices"][0]["finish_reason"] = "stop";

  // tool_calls 聚合：按 index 合并 name + arguments 片段
  const toolCallMap = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();

  for (const chunk of chunks) {
    for (const choice of chunk.choices) {
      // 聚合 content
      if (choice.delta.content) {
        content += choice.delta.content;
      }

      // 聚合 tool_calls delta
      if (choice.delta.tool_calls) {
        for (const tc of choice.delta.tool_calls) {
          const existing = toolCallMap.get(tc.index) ?? {
            id: "",
            name: "",
            arguments: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments)
            existing.arguments += tc.function.arguments;
          toolCallMap.set(tc.index, existing);
        }
      }

      if (choice.finish_reason) {
        finishReason =
          choice.finish_reason as OpenAIChatResponse["choices"][0]["finish_reason"];
      }
    }
  }

  // 构建 message — 有 tool_calls 时 content 为 null
  const hasToolCalls = toolCallMap.size > 0;
  let toolCalls = Array.from(toolCallMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => ({
      id: tc.id || `call_${Date.now()}`,
      type: "function" as const,
      function: { name: tc.name, arguments: tc.arguments || "{}" },
    }));

  // 单响应工具数超上限时截断，避免恶意/异常响应携带海量 tool_calls
  if (typeof maxToolCalls === "number" && maxToolCalls > 0 && toolCalls.length > maxToolCalls) {
    toolCalls = toolCalls.slice(0, maxToolCalls);
  }

  const message: OpenAIMessage = hasToolCalls
    ? { role: "assistant", content: null, tool_calls: toolCalls }
    : { role: "assistant", content };

  return {
    id: chunks[0]?.id ?? CHAT_ID,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: hasToolCalls ? "tool_calls" : finishReason,
      },
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
  };
}
