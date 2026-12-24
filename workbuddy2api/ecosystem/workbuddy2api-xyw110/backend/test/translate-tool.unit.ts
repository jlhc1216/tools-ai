/**
 * translate tool 消息转换单测（tsx 运行）
 * 覆盖：preserveToolMessages 开/关、assistant.tool_calls 保留、content=null 处理。
 */
import { openaiToCodeBuddy } from "../src/services/translate.js";
import type { OpenAIChatRequest, OpenAIMessage } from "../src/types/openai.js";

function user(c: string): OpenAIMessage {
  return { role: "user", content: c };
}
function assistantTool(name: string): OpenAIMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }],
  };
}
function toolResult(name: string): OpenAIMessage {
  return { role: "tool", tool_call_id: "c1", name, content: "result-here" };
}
function fnResult(name: string): OpenAIMessage {
  return { role: "function", name, content: "fn-result" };
}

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

// 开启保留：tool/function → user 文本，assistant.tool_calls 保留
{
  const r = openaiToCodeBuddy(
    {
      model: "m",
      messages: [user("a"), assistantTool("get"), toolResult("get"), fnResult("fn")],
    } as OpenAIChatRequest,
    undefined,
    { preserveToolMessages: true }
  );
  const roles = r.messages.map((m) => m.role);
  check("开启后角色序列含 2 个 user+1 assistant", JSON.stringify(roles) === JSON.stringify(["user", "assistant", "user", "user"]));
  const toolUser = r.messages[2];
  check("tool 结果转为 user 且含 name", toolUser.role === "user" && toolUser.content.includes("name=get"));
  check("tool 结果含原文", toolUser.content.includes("result-here"));
  const fnUser = r.messages[3];
  check("function 结果转为 user 且含 name", fnUser.role === "user" && fnUser.content.includes("name=fn"));
  const asst = r.messages[1];
  check("assistant 工具调用扁平化为文本", asst.content.includes("[调用工具]") && asst.content.includes("name=get"));
  check("assistant 角色保持", asst.role === "assistant");
}

// 关闭保留：tool/function 被过滤（旧行为）
{
  const r = openaiToCodeBuddy(
    {
      model: "m",
      messages: [user("a"), assistantTool("get"), toolResult("get")],
    } as OpenAIChatRequest,
    undefined,
    { preserveToolMessages: false }
  );
  const roles = r.messages.map((m) => m.role);
  check("关闭后过滤 tool 消息", JSON.stringify(roles) === JSON.stringify(["user", "assistant"]));
}

console.log(`\ntranslate tool 单测: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
