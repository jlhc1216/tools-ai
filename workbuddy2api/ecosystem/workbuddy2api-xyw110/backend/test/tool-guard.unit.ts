/**
 * 工具循环防护单测（tsx 运行）
 * 覆盖：无状态历史分析、轮数上限、递归深度上限、关闭开关、指标统计。
 */
import {
  analyzeToolHistory,
  evaluateGuard,
  buildBlockedMessage,
} from "../src/services/tool-guard.js";
import type { OpenAIChatRequest, OpenAIMessage } from "../src/types/openai.js";
import type { ChatGuardConfig } from "../src/config.js";

function user(c: string): OpenAIMessage {
  return { role: "user", content: c };
}
function assistantTool(name: string, id = "c1"): OpenAIMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  };
}
function toolResult(name: string, id = "c1"): OpenAIMessage {
  return { role: "tool", tool_call_id: id, name, content: "ok" };
}

function req(messages: OpenAIMessage[]): OpenAIChatRequest {
  return { model: "m", messages } as OpenAIChatRequest;
}

const baseCfg: ChatGuardConfig = {
  preserveToolMessages: true,
  loopDetectionEnabled: true,
  maxToolRounds: 3,
  maxRecursionDepth: 2,
  maxToolCallsPerResponse: 16,
  maxOutputChars: 1000,
};

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}`);
  }
}

// 1. 无工具调用 → 放行
{
  const r = evaluateGuard(req([user("hi")]), baseCfg);
  check("无工具调用放行", r.allowed === true && r.code === undefined);
}

// 2. 工具轮数低于上限 → 放行
{
  const r = evaluateGuard(
    req([user("a"), assistantTool("x"), toolResult("x"), assistantTool("y")]),
    baseCfg
  );
  check("2 轮低于上限放行", r.allowed === true);
  check(
    "指标: assistantToolCallCount=2",
    r.metrics.assistantToolCallCount === 2
  );
  check("指标: toolResultCount=1", r.metrics.toolResultCount === 1);
}

// 3. 轮数达到上限 → 阻断 TOOL_LOOP_LIMIT
{
  const r = evaluateGuard(
    req([
      user("a"),
      assistantTool("x", "1"),
      toolResult("x", "1"),
      assistantTool("y", "2"),
      toolResult("y", "2"),
      assistantTool("z", "3"),
    ]),
    baseCfg
  );
  check("3 轮达上限阻断", r.allowed === false && r.code === "TOOL_LOOP_LIMIT");
}

// 4. 递归深度超限（轮数上限放宽）→ 阻断 TOOL_RECURSION_DEPTH
{
  const cfg: ChatGuardConfig = {
    ...baseCfg,
    maxToolRounds: 10,
    maxRecursionDepth: 2,
  };
  const r = evaluateGuard(
    req([
      user("a"),
      assistantTool("x"),
      assistantTool("x"),
      assistantTool("x"),
    ]),
    cfg
  );
  check(
    "连续重复同工具阻断",
    r.allowed === false && r.code === "TOOL_RECURSION_DEPTH"
  );
  check("repeatedRunLength=3", r.metrics.repeatedRunLength === 3);
}

// 5. 关闭检测 → 放行
{
  const cfg: ChatGuardConfig = { ...baseCfg, loopDetectionEnabled: false };
  const r = evaluateGuard(
    req([
      user("a"),
      assistantTool("x", "1"),
      toolResult("x", "1"),
      assistantTool("y", "2"),
      toolResult("y", "2"),
      assistantTool("z", "3"),
    ]),
    cfg
  );
  check("关闭检测后放行", r.allowed === true);
}

// 6. 阻断提示文本包含阈值信息
{
  const metrics = analyzeToolHistory(
    req([
      user("a"),
      assistantTool("x", "1"),
      toolResult("x", "1"),
      assistantTool("y", "2"),
      toolResult("y", "2"),
      assistantTool("z", "3"),
    ]).messages
  );
  const msg = buildBlockedMessage("TOOL_LOOP_LIMIT", metrics, baseCfg);
  check("提示含轮数阈值", msg.includes(String(baseCfg.maxToolRounds)));
}

// 7. 角色序列正确
{
  const m = analyzeToolHistory(
    req([user("a"), assistantTool("x"), toolResult("x")]).messages
  );
  check(
    "roles 序列正确",
    JSON.stringify(m.roles) === JSON.stringify(["user", "assistant", "tool"])
  );
}

// 8. 多轮对话：user 消息重置计数，不累计历史轮数
{
  const r = evaluateGuard(
    req([
      user("第一轮"),
      assistantTool("x", "1"),
      toolResult("x", "1"),
      assistantTool("y", "2"),
      toolResult("y", "2"),
      user("第二轮"),
      assistantTool("z", "3"),
    ]),
    baseCfg
  );
  check("多轮对话重置后放行", r.allowed === true);
  check(
    "重置后 assistantToolCallCount=1",
    r.metrics.assistantToolCallCount === 1
  );
  check("重置后 toolResultCount=0", r.metrics.toolResultCount === 0);
  check(
    "重置后 roles 仅含当前轮",
    JSON.stringify(r.metrics.roles) === JSON.stringify(["user", "assistant"])
  );
}

console.log(`\n工具防护单测: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
