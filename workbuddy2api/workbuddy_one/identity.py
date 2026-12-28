"""出站身份：我们向上游声称自己是哪个客户端。

**为什么需要这个模块**

上游（copilot.tencent.com / www.workbuddy.ai）会把请求归属到某个「使用端」，
归属依据就是请求头里的客户端身份。2026-09-20 用真实双账号实测到三条硬事实：

1. 自报网关名会被**直接拒绝**。带着 `User-Agent: Workbuddy2API/0.4` 打
   `/v3/config` 得到 `400 {"code":12403,"msg":"check ua, get coding copilot
   version error"}`——上游会从 UA 里解析客户端版本号，解析不出就拒。换成官方
   UA 立刻 200。
2. **同一个账号换 UA 会拿到不同的模型目录**。国际版桌面端 UA 给 21 个 cli
   白名单模型，CLI UA 只有 20 个；国内版反过来，桌面端 UA 的 cli 白名单**为空**。
   所以 UA 不是"礼貌标识"，而是会改变功能结果的路由参数（按区域取值见 region.py）。
3. **不提供 id 时，上游会替我们编一个**。2026-09-20 逐头实测出的归属关系：

   | 我们发送的头 | SSE 里的 `id` | 响应头 `x-request-id` |
   |---|---|---|
   | （都不发） | 上游合成 `cmb-<uuid1>` | 上游生成 UUID |
   | `X-Request-ID` | 上游合成 | **原样回显我们的值** |
   | `X-Conversation-Message-ID` | **原样回显我们的值** | 上游生成 UUID |
   | `X-Conversation-ID` / `X-Session-ID` / `X-Conversation-Request-ID` | 上游合成 | 上游生成 UUID |

   即：**请求 id 看 `X-Request-ID`，消息 id 看 `X-Conversation-Message-ID`**，
   另外三个头单独发送没有任何可观察效果。

4. **控制台的「使用端」由 `X-IDE-Name` 决定**，与 UA 无关。2026-09-20 用 4 组
   对照请求（同账号 / 同模型 / 同 prompt，只改自报身份）定位：

   | 变体 | 控制台「使用端」 |
   |---|---|
   | 完全不带自报身份头 | `-`（上游认不出客户端） |
   | 只把 `X-IDE-Type` 改成 `WorkBuddy` | `CLI`（没变 → Type 不是开关） |
   | 只把 `X-IDE-Name` 改成 `WorkBuddy` | **`WorkBuddy`**（Name 就是开关） |
   | UA 换成 `WorkBuddy/5.4.2` | `CLI`（没变 → UA 不是开关） |

   所以「使用端」跟着 `region.ide_name()` 走：国际版 `WorkBuddy`，国内版 `CLI`。
   注意它和 UA 是**两个独立的开关**——UA 影响模型目录（见上一条），
   `X-IDE-Name` 只影响这一列显示，改一个不会连带改另一个。

5. **控制台「请求」列的那个 id 由 `X-Conversation-Request-ID` 决定**。2026-09-20
   三个候选头各发一条对照实测（国际版，标记 CW4/CW5/CW6，值都是同一个 32 位 hex）：

   | 我们发送的头 | 控制台「请求」列 |
   |---|---|
   | `X-Conversation-ID`（CW4） | 仍是上游合成的 `crb-<uuid1>` |
   | `X-Session-ID`（CW5） | 仍是上游合成的 `crb-<uuid1>` |
   | **`X-Conversation-Request-ID`（CW6）** | **原样回显我们的值（纯 32 位 hex）** |

   这就解释了那个一直对不上的 `crb-` 前缀：它是上游替我们**代造的
   Conversation Request id**（对应关系很整齐：`crb-` ↔ conversation **r**equest、
   `cmb-` ↔ conversation **m**essage）。官方桌面端有状态、每请求自带这个头，
   所以它的记录是纯 hex；我们此前不发，于是全被代造成 `crb-`。

   **这个头对 prompt cache 零影响**（2026-09-20 实测，同一账号同一段 2358 token
   的长 prompt 连发 5 次，`usage.prompt_cache_hit_tokens`）：

   | 请求 | 带的头 | hit / miss |
   |---|---|---|
   | P1 冷启动 | 不带 | 0 / 2358 |
   | P2 基线 | 不带 | **2304 / 54** |
   | P3 | `X-Conversation-Request-ID`（新值） | **2304 / 54** |
   | P4 | `X-Conversation-Request-ID`（又换新值） | **2304 / 54** |
   | P5 复核 | 不带 | **2304 / 54** |

   每请求换新值命中率完全不变 → 上游缓存是**账号 + prompt 前缀**维度的
   （与 `gateway/session.py` 的账号粘性假设一致），不是会话 id 维度的。

**0.6.7：按官方 CLI 抓包补齐指纹与会话 id**

参考实现 cli2api 对当前官方桌面端（内嵌 CLI，OpenAI Node SDK）抓包，官方聊天
请求的形状是：

  - `X-Request-ID` 与 `X-Conversation-Message-ID` 同值：每请求新铸的 32 位 hex；
  - `X-Conversation-ID` 与 `X-Conversation-Request-ID` 同值：带连字符的 UUID，
    **同一会话内保持不变**（官方 CLI 的 session.id）；
  - 额外带 OpenAI Node SDK 指纹（`X-Stainless-*` 八个头）、`X-Agent-Purpose` /
    `X-Agent-Runtime` 等 CLI 通道头，`Accept: application/json`；chat 请求**不带**
    Origin/Referer（官方 SDK 请求本来就不带，我们此前也没带）。

本模块据此升级（0.6.7）：

  - `X-Conversation-ID` 改为发送，但**绝不每请求随机**：值由
    `conversation_id_for(uid, session_key)` 按「账号 + 会话键」派生，同一会话的
    每一轮复用同一个 id（不同账号/会话互不相同）。此前不发是担心随机值打散
    prompt cache；派生值稳定，且与 `gateway/session.py` 的账号粘性同源，既对齐
    官方行为，也不引入缓存风险。
  - `X-Conversation-Request-ID` 与 `X-Conversation-ID` 同值（官方抓包如此）。
    旧版与 `X-Request-ID` 共用 32 位 hex 是简化写法，外观上即可被区分出来。
  - `X-Session-ID` 仍然不发：当前官方客户端抓包里也没有这个头。

`X-Conversation-Message-ID` 继续与 `X-Request-ID` 同值（近几版官方 CLI 抓包即
如此；早期桌面端曾三者各不相同）。SSE 消息 id 与响应头 `x-request-id` 仍可用
`X-Request-ID` 对账。
"""
from __future__ import annotations

import hashlib
import os
import uuid

from . import region

# 官方客户端的静态身份头。取值来自 CodeBuddy CLI 2.139.0 / WorkBuddy 桌面端的
# 逆向实现（ReferenceProject/cli2api 的 workbuddy provider），实测两区域都接受。
#
# 这里**没有** `X-IDE-Name`：它决定控制台里的「使用端」标识，必须按区域取值
# （国际版 WorkBuddy / 国内版 CLI），由 `identity_headers()` 注入。
# `X-IDE-Type` 保持 CLI 不动：实测它不是「使用端」的开关，改它没有收益。
_IDENTITY = {
    "Accept": "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "X-Product": "SaaS",
    "X-IDE-Type": "CLI",
    "X-IDE-Version": "2.139.0",
    "X-Product-Version": "2.139.0",
    "X-Private-Data": "false",
}

# 官方 CLI 聊天链路的 OpenAI Node SDK 指纹 + CLI 通道头（0.6.7，来自 cli2api 对
# 当前官方桌面端内嵌 CLI 的抓包）。旧版的聊天头只有 X-Agent-Type/Intent 两个，
# 缺了 SDK 指纹，WAF/风控侧一眼就能与官方流量区分开。
#
# 注意：
#  - OS / Arch 固定写捕获值（MacOS / arm64），**不能**跟随网关所在机器变化——
#    否则等于把部署机平台报给上游，反而更可疑；
#  - `Accept: application/json` 是官方 SDK 的取值（身份头里那个 `*/*` 留给
#    目录/计费等非 chat 接口）；
#  - `X-Department-Info` 官方 chat 固定发送，个人账号无部门时发空值（不要改成
#    X-No-* 占位）。
_CHAT_SDK_FINGERPRINT = {
    "Accept": "application/json",
    "X-Agent-Type": "main",
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-Agent-Runtime": "local-agent",
    "X-Stainless-Lang": "js",
    "X-Stainless-Package-Version": "6.25.0",
    "X-Stainless-OS": "MacOS",
    "X-Stainless-Arch": "arm64",
    "X-Stainless-Runtime": "node",
    "X-Stainless-Runtime-Version": "v22.21.1",
    "X-Stainless-Retry-Count": "0",
    "X-Stainless-Timeout": "1200",
    "X-Department-Info": "",
}


def new_request_id() -> str:
    """生成一个请求 id：32 位十六进制，与官方 CLI 的 X-Request-ID 同格式。"""
    return os.urandom(16).hex()


def new_conversation_id() -> str:
    """生成一个带连字符的 UUIDv4 会话 id（官方客户端无会话时每次新建一个）。"""
    return str(uuid.uuid4())


def conversation_id_for(uid: str, session_key: str) -> str:
    """(账号 uid, 会话键) → 稳定的带连字符 UUID 会话 id（同会话复用）。

    用 SHA-256 派生而不是随机数：同一账号同一会话的每一轮拿到同一个 id，
    不同账号、不同会话互不相同。官方 CLI 的 `X-Conversation-ID` 在一个会话里
    保持不变；即便上游拿它做会话归属或 prompt cache 键，稳定值也只会与
    `gateway/session.py` 的账号粘性同向，不会打散缓存。
    """
    raw = bytearray(hashlib.sha256(f"{uid}|{session_key}".encode("utf-8")).digest()[:16])
    raw[6] = (raw[6] & 0x0F) | 0x40   # UUID v4 形态
    raw[8] = (raw[8] & 0x3F) | 0x80   # RFC 4122 variant
    h = raw.hex()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


def identity_headers(domain: str | None) -> dict:
    """身份头（含按区域选定的 UA 与「使用端」标识）。

    适用于所有出站请求；调用方可以在此基础上再覆盖单项。
    """
    return dict(_IDENTITY, **{
        "User-Agent": region.user_agent(domain),
        "X-IDE-Name": region.ide_name(domain),
    })


def chat_headers(domain: str | None, *, uid: str = "", session_key: str = "") -> dict:
    """聊天链路额外需要的头（对齐官方 CLI 聊天请求的形状）。

    与 `identity_headers` 分开，是因为只有 chat 需要每请求 id / SDK 指纹。
    带上之后上游才会用我们的 id 记账（而不是自己编一个），控制台里也才能把
    这条请求归属到具体客户端，而不是显示成「使用端 -」的匿名流量。

    id 头的官方形状（0.6.7）：
      - `X-Request-ID`              → 响应头 `x-request-id`（每请求新铸）
      - `X-Conversation-Message-ID` → SSE 里的消息 `id`（与 X-Request-ID 同值）
      - `X-Conversation-ID`         → 会话 id（带连字符 UUID；同账号同会话稳定）
      - `X-Conversation-Request-ID` → 控制台「请求」列的 id（与 X-Conversation-ID 同值）

    session_key 来自 `gateway.session.extract_session_key`（与选号粘性同源）；
    为空时按官方「无会话」行为每次新建一个临时会话 id。
    """
    request_id = new_request_id()
    conversation_id = (conversation_id_for(uid, session_key) if session_key
                       else new_conversation_id())
    return dict(identity_headers(domain), **_CHAT_SDK_FINGERPRINT, **{
        "X-Request-ID": request_id,                # → 响应头 x-request-id
        "X-Conversation-Message-ID": request_id,   # → SSE 里的 id（消息 id）
        "X-Conversation-ID": conversation_id,      # 会话 id（同会话复用）
        "X-Conversation-Request-ID": conversation_id,  # → 控制台「请求」列的 id
    })
