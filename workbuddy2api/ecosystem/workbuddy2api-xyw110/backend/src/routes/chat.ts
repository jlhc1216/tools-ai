import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type {
  OpenAIChatRequest,
  OpenAIChatChunk,
  OpenAIMessage,
  OpenAIChatResponse,
} from "../types/openai.js";
import * as credentials from "../services/credential-store.js";
import {
  openaiToCodeBuddy,
  codeBuddySSEToOpenAIChunk,
  createDoneSSE,
  chunksToOpenAIResponse,
} from "../services/translate.js";
import { streamRequest, refreshAccessToken } from "../services/proxy.js";
import { logger, createTraceLogger } from "../utils/logger.js";
import { config } from "../config.js";
import { getCheapestModel } from "./models.js";
import { loadAlias } from "../services/leaderboard/index.js";
import { recordUsage, recordFailure, estimateTokens } from "../services/usage-stats.js";
import {
  evaluateGuard,
  buildBlockedMessage,
} from "../services/tool-guard.js";

/** 从 OpenAI 请求消息中提取纯文本内容（用于 token 估算） */
function extractPromptText(messages: OpenAIChatRequest["messages"]): string {
  return messages
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join("\n");
}

/** 将错误归类为统计用的错误类型 */
function classifyError(err: Error): string {
  const msg = err?.message ?? "";
  if (/401|403|认证|unauthorized|forbidden/i.test(msg)) return "auth";
  if (/timeout|ETIMEDOUT|ECONN|abort|econnreset/i.test(msg)) return "timeout";
  if (/5\d\d/i.test(msg)) return "upstream-5xx";
  if (/4\d\d/i.test(msg)) return "upstream-4xx";
  return "unknown";
}

/** 生成一条纯 content 的 OpenAI SSE chunk 文本 */
function buildContentChunk(text: string, model: string, id: string): string {
  const chunk: OpenAIChatChunk = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta: { content: text },
        finish_reason: null,
      },
    ],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * 对话中止前的上下文快照：角色序列 + 末 3 条消息摘要，便于事后排障。
 */
function contextSnapshot(messages: OpenAIMessage[]) {
  const roles = messages.map((m) => m.role);
  const tail = messages.slice(-3).map((m) => {
    const toolName =
      m.role === "assistant" && m.tool_calls?.length
        ? m.tool_calls.map((t) => t.function?.name).join(",")
        : (m as { name?: string }).name ?? null;
    const content =
      typeof m.content === "string"
        ? m.content.slice(0, 200)
        : m.tool_calls
          ? "[tool_calls]"
          : "";
    return { role: m.role, tool: toolName, content };
  });
  return { roleCount: roles.length, roles, tail };
}

/**
 * 创建安全的 SSE 写入器：处理客户端断连（EPIPE/close）、背压队列与写入异常，
 * 确保长文本输出或中途断开不会让进程崩溃。
 */
function createSafeWriter(
  raw: ServerResponse,
  onAbort: () => void
) {
  let aborted = false;
  let paused = false;
  const pending: string[] = [];
  const MAX_PENDING = 2048; // 背压队列上限，防止内存无限增长

  const flush = () => {
    while (pending.length > 0) {
      const chunk = pending.shift()!;
      let ok = true;
      try {
        ok = raw.write(chunk);
      } catch {
        aborted = true;
        onAbort();
        return;
      }
      if (!ok) return; // 仍需等待 drain
    }
    paused = false;
  };

  raw.on("error", (err: Error) => {
    if (aborted) return;
    aborted = true;
    logger.warn({ err }, "响应流 error，停止写入");
    onAbort();
  });
  raw.on("close", () => {
    // 正常 end() 后 writableFinished 为 true；否则视为客户端断开
    if (!aborted && !raw.writableFinished) {
      aborted = true;
      onAbort();
    }
  });
  raw.on("drain", () => {
    if (paused) {
      paused = false;
      flush();
    }
  });

  return {
    get aborted() {
      return aborted;
    },
    write(sse: string): boolean {
      if (aborted) return false;
      if (paused) {
        if (pending.length < MAX_PENDING) pending.push(sse);
        return false;
      }
      let ok = true;
      try {
        ok = raw.write(sse);
      } catch (err) {
        aborted = true;
        logger.warn({ err }, "响应流写入异常，停止写入");
        onAbort();
        return false;
      }
      if (!ok) paused = true;
      return ok;
    },
    end() {
      if (aborted) return;
      try {
        raw.end();
      } catch {
        /* 忽略已断开的连接 */
      }
    },
  };
}

/** 带自动刷新重试的流式请求包装器 */
function doStreamRequest(
  cred: ReturnType<typeof credentials.getActive>,
  codebuddyReq: ReturnType<typeof openaiToCodeBuddy>,
  onData: (line: string) => void,
  onEnd: () => void,
  onError: (err: Error) => void
): void {
  if (!cred) {
    onError(new Error("无可用凭证"));
    return;
  }

  // 只对 local-file 凭证尝试自动刷新
  const canRefresh = cred.type === "local-file" && !!cred.accessToken;

  streamRequest(
    cred,
    codebuddyReq,
    onData,
    onEnd,
    onError,
    canRefresh
      ? () => {
          // onAuthError 回调：在 streamRequest 检测到 401/403 时触发
          logger.warn("上游认证失败，尝试刷新 token 后重试");
          refreshAccessToken(cred)
            .then(({ accessToken, refreshToken }) => {
              credentials.updateCredentialToken(
                cred.id,
                accessToken,
                refreshToken
              );
              const refreshedCred = { ...cred, accessToken, refreshToken };
              // 用新 token 重试，不再传 onAuthError 防止无限循环
              streamRequest(
                refreshedCred,
                codebuddyReq,
                onData,
                onEnd,
                onError
              );
            })
            .catch((refreshErr) => {
              logger.error({ err: refreshErr }, "token 刷新失败");
            });
        }
      : undefined
  );
}

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/v1/chat/completions",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const traceId = randomUUID();
      const trace = createTraceLogger(traceId);

      const cred = credentials.getNextRoundRobin();
      if (!cred) {
        return reply.status(401).send({ error: "无可用凭证，请先配置" });
      }

      const openaiReq = req.body as OpenAIChatRequest;
      if (!openaiReq.messages || !Array.isArray(openaiReq.messages)) {
        return reply.status(400).send({ error: "缺少 messages 字段" });
      }

      let model = openaiReq.model || "auto";

      // auto-cheapest 路由：替换为每日筛选出的经济别名模型
      if (model === "auto-cheapest") {
        const state = loadAlias();
        const target = state?.selectedModelId ?? getCheapestModel();
        if (!target) {
          return reply
            .status(503)
            .send({ error: "auto-cheapest: 无可用模型（筛选未产生结果且无兜底）" });
        }
        openaiReq.model = target;
        model = target;
        trace.info(
          { target, tier: state?.tier ?? "fallback", reason: state?.reason ?? null },
          "auto-cheapest 路由到经济别名模型"
        );
      }

      // —— 工具循环防护：无状态分析入站消息历史 ——
      const guard = evaluateGuard(openaiReq, config.chat);
      trace.info(
        {
          toolGuard: {
            allowed: guard.allowed,
            code: guard.code ?? null,
            metrics: guard.metrics,
          },
        },
        "tool.guard"
      );

      const codebuddyReq = openaiToCodeBuddy(openaiReq, undefined, {
        preserveToolMessages: config.chat.preserveToolMessages,
      });
      const isStreaming = openaiReq.stream === true;

      // 记录请求起始时间，用于延迟统计
      const startedAt = Date.now();

      // 提取 prompt 文本用于 token 估算
      const promptText = extractPromptText(openaiReq.messages);
      const promptTokens = estimateTokens(promptText);

      trace.info({ model, stream: isStreaming }, "收到聊天请求");

      // 阻断：直接返回友好提示（不返回 5xx，避免客户端重试放大循环）
      if (!guard.allowed && guard.code) {
        const msg = buildBlockedMessage(guard.code, guard.metrics, config.chat);
        trace.warn(
          {
            code: guard.code,
            reason: guard.reason ?? null,
            metrics: guard.metrics,
            contextSnapshot: contextSnapshot(openaiReq.messages),
          },
          "tool.guard.blocked"
        );
        trace.info({ finish_reason: "stop", blocked: true }, "completion");
        if (isStreaming) {
          reply.raw.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          const id = "chatcmpl-" + traceId.slice(0, 8);
          reply.raw.write(buildContentChunk(msg, model, id));
          reply.raw.write(createDoneSSE());
          reply.raw.end();
          return reply;
        }
        const blockedResp: OpenAIChatResponse = {
          id: "chatcmpl-" + traceId.slice(0, 8),
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: msg },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        return reply.send(blockedResp);
      }

      if (isStreaming) {
        // 流式响应：直接 SSE 逐块转发，同时收集 completion 文本
        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const writer = createSafeWriter(reply.raw, () => {
          trace.warn(
            { contextSnapshot: contextSnapshot(openaiReq.messages) },
            "stream.aborted"
          );
        });

        let chunkIndex = 0;
        let completionText = "";
        let forwardedContentChars = 0;
        let contentTruncated = false;
        const maxOutputChars = config.chat.maxOutputChars;
        const toolChain: { id: string; name: string; argsLen: number }[] = [];
        const noticeId = "chatcmpl-" + traceId.slice(0, 8);

        doStreamRequest(
          cred,
          codebuddyReq,
          (dataLine) => {
            if (writer.aborted) return;

            // 超长截断：累计 content 字符，超过上限后清空后续内容增量，仅保留非 content 部分
            try {
              const raw = JSON.parse(dataLine);
              const deltaContent = raw?.choices?.[0]?.delta?.content;
              if (typeof deltaContent === "string" && deltaContent.length > 0) {
                forwardedContentChars += deltaContent.length;
                if (forwardedContentChars > maxOutputChars) {
                  raw.choices[0].delta.content = "";
                  contentTruncated = true;
                  dataLine = JSON.stringify(raw);
                }
              }
            } catch {
              /* 交给原转换兜底 */
            }

            const sse = codeBuddySSEToOpenAIChunk(dataLine, model, chunkIndex++);
            if (sse) {
              // 从 SSE 中提取 content 用于统计，提取 tool_calls 用于链路日志
              try {
                const jsonStr = sse.replace(/^data: /, "").trim();
                if (jsonStr) {
                  const parsed = JSON.parse(jsonStr);
                  const delta = parsed.choices?.[0]?.delta;
                  if (delta?.content) {
                    completionText += delta.content;
                  }
                  if (delta?.tool_calls) {
                    for (const tc of delta.tool_calls) {
                      const existing = toolChain.find((t) => t.id === tc.id);
                      if (existing) {
                        if (tc.function?.name) existing.name += tc.function.name;
                        if (tc.function?.arguments)
                          existing.argsLen += tc.function.arguments.length;
                      } else {
                        toolChain.push({
                          id: tc.id ?? `call_${toolChain.length}`,
                          name: tc.function?.name ?? "",
                          argsLen: tc.function?.arguments?.length ?? 0,
                        });
                      }
                    }
                  }
                }
              } catch {
                /* 忽略解析失败 */
              }
              writer.write(sse);
            }
          },
          () => {
            // 超长截断：结束前追加提示
            if (contentTruncated && !writer.aborted) {
              writer.write(
                buildContentChunk(
                  "\n（输出已达长度上限，已安全截断）",
                  model,
                  noticeId
                )
              );
            }
            const completionTokens = estimateTokens(completionText);
            const latencyMs = Date.now() - startedAt;
            recordUsage(
              cred.id,
              cred.name,
              model,
              promptTokens,
              completionTokens,
              latencyMs
            );
            trace.info(
              {
                credName: cred.name,
                model,
                promptTokens,
                completionTokens,
                latencyMs,
                finish_reason: "stop",
                blocked: false,
                toolCallChain: toolChain,
              },
              "tool.chain"
            );
            writer.write(createDoneSSE());
            writer.end();
          },
          (err) => {
            trace.error(
              {
                err,
                contextSnapshot: contextSnapshot(openaiReq.messages),
                toolCallChain: toolChain,
              },
              "stream.error"
            );
            recordFailure(
              cred.id,
              cred.name,
              model,
              classifyError(err),
              Date.now() - startedAt,
              promptTokens
            );
            if (!writer.aborted) {
              writer.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
              writer.write(createDoneSSE());
              writer.end();
            }
          }
        );
      } else {
        // 非流式：收集所有 chunks 后聚合返回
        const chunks: OpenAIChatChunk[] = [];
        let chunkIndex = 0;

        await new Promise<void>((resolve) => {
          doStreamRequest(
            cred,
            codebuddyReq,
            (dataLine) => {
              const sseStr = codeBuddySSEToOpenAIChunk(
                dataLine,
                model,
                chunkIndex++
              );
              if (sseStr) {
                // 从 SSE 字符串中反解析出 chunk 对象
                const jsonStr = sseStr.replace(/^data: /, "").trim();
                if (jsonStr) {
                  try {
                    chunks.push(JSON.parse(jsonStr));
                  } catch {
                    /* 忽略解析失败的 chunk */
                  }
                }
              }
            },
            () => {
              const response = chunksToOpenAIResponse(
                chunks,
                model,
                config.chat.maxToolCallsPerResponse
              );
              // 从聚合结果中提取 completion 文本统计
              const message = response.choices?.[0]?.message;
              const completionText =
                typeof message?.content === "string" ? message.content : "";
              const completionTokens = estimateTokens(completionText);
              const latencyMs = Date.now() - startedAt;
              recordUsage(
                cred.id,
                cred.name,
                model,
                promptTokens,
                completionTokens,
                latencyMs
              );
              trace.info(
                {
                  credName: cred.name,
                  model,
                  promptTokens,
                  completionTokens,
                  latencyMs,
                  finish_reason: response.choices?.[0]?.finish_reason,
                  blocked: false,
                  toolCallChain: (message?.tool_calls ?? []).map((t) => ({
                    id: t.id,
                    name: t.function.name,
                    argsLen: t.function.arguments.length,
                  })),
                },
                "tool.chain"
              );
              reply.send(response);
              resolve();
            },
            (err) => {
              trace.error(
                {
                  err,
                  contextSnapshot: contextSnapshot(openaiReq.messages),
                },
                "stream.error"
              );
              recordFailure(
                cred.id,
                cred.name,
                model,
                classifyError(err),
                Date.now() - startedAt,
                promptTokens
              );
              reply.status(502).send({ error: `上游错误: ${err.message}` });
              resolve();
            }
          );
        });
        return reply;
      }
    }
  );
}
