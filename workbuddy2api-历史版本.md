# WorkBuddy2API 历史版本

WorkBuddy2API 的源码包全部归档在本仓库 Releases 里，点开即从本仓库直接下载。当前最新版为 **0.7.0**（源码也在 [`workbuddy2api/`](./workbuddy2api) 目录在线浏览）。

| 版本 | 大小 | schema | 源码包 | SHA256 |
| --- | --- | --- | --- | --- |
| 0.7.0（最新） | 1.3 MB | v9 | [WorkBuddy2API-0.7.0-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.7.0/WorkBuddy2API-0.7.0-source.zip) | `b9e4999695af3aef403904da5e9158e55630953af8c2eb004684c10aa674c89f` |
| 0.6.9 | 1.3 MB | v9 | [Workbuddy2API-0.6.9-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.9/WorkBuddy2API-0.6.9-source.zip) | `fad41bed4d198900fc4cd77c9b89d2be58aa3f79f84c186d845d90d3468e95b6` |
| 0.6.8 | 1.3 MB | v9 | [Workbuddy2API-0.6.8-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.8/Workbuddy2API-0.6.8-source.zip) | `88647b942f82f6e8140be5449ea3fec5c148ba89c33d87da25cd46b8879028cc` |
| 0.6.7 | 1.3 MB | v9 | [Workbuddy2API-0.6.7-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.7/Workbuddy2API-0.6.7-source.zip) | `6f33365dd0187012690cbe6b620aff6a73f89c8455c387f038cd301446f4fa14` |
| 0.6.6 | 1.3 MB | v9 | [Workbuddy2API-0.6.6-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.6/Workbuddy2API-0.6.6-source.zip) | `2a1750f887042a5010cedde11e2484224a647ed3ea7ee9f02c54c11f8cc50749` |
| 0.6.5 | 1.3 MB | v9 | [Workbuddy2API-0.6.5-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.5/Workbuddy2API-0.6.5-source.zip) | `14ff9a40f302d56ac895174e309f6b5e116cef9fd36161dd7585f502f1eed5fd` |
| 0.6.4 | 1.3 MB | v8 | [Workbuddy2API-0.6.4-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.4/Workbuddy2API-0.6.4-source.zip) | `f098336a23474f051c2e5682e3a510b0cfb2e4f6aae8935aa68965367d227440` |

## 各版本说明

- **0.7.0**（2026-12-30）：登录态稳定性修复，无接口/schema 变更 —— 上游 401 时先强制刷新一次 token 并用新 token 重试一次（并发去重）；任意 401（含 APISIX HTML 401、`Session has been revoked`、12153）统一归类 `session_dead`，自动停用账号并写入原因；三协议流式/非流式对外不再透传 401，改为 503 `account_session_expired` 并提示到管理页重新扫码登录；refreshToken 已吊销时只能重新登录。见源码包内 `docs/发布说明-0.7.0.md` 或 [Release 说明](https://github.com/jlhc1216/tools-ai/releases/tag/workbuddy2api-v0.7.0)。
- **0.6.9**（2026-12-29）：回滚官方客户端指纹伪装，无接口/schema 变更 —— 移除 0.6.7 为“更像官方 CLI”而加的 OpenAI Node SDK `X-Stainless-*` 指纹头、`X-Agent-Purpose`/`X-Agent-Runtime`、`X-Department-Info`、`X-Conversation-ID`，`X-Private-Data` 恢复固定 `false`，聊天身份头回到 0.6.6 行为；保留 0.6.7 的连接稳定性（快速失败重试/自动换号/代理热更新）与 0.6.8 的签到修复。见源码包内 `docs/发布说明-0.6.9.md` 或 [Release 说明](https://github.com/jlhc1216/tools-ai/releases/tag/workbuddy2api-v0.6.9)。
- **0.6.8**（2026-12-29）：修复签到假阳性（没签到却显示「已签到」），无接口/schema 变更 —— 签到日界固定 CST，用上游 `checkin_dates` 复核 `today_checked_in`；`daily-checkin` 后必须二次查询确认才写本地账；未确认的账号显示「待上游确认」并自动重试；手动签到强制重查并真正发起幂等签到。见源码包内 `docs/发布说明-0.6.8.md` 或 [Release 说明](https://github.com/jlhc1216/tools-ai/releases/tag/workbuddy2api-v0.6.8)。
- **0.6.7**（2026-12-28）：连接更稳 + 官方客户端指纹对齐，无接口/schema 变更 —— 连接层快速失败先在原账号换新连接重试一次，仍失败自动换健康账号且原账号只记连败不立刻冷却；WebUI 改 PROXY 后共享客户端自动重建；chat 补齐官方 CLI 的 OpenAI Node SDK 指纹头、`X-Agent-Purpose/Runtime`、按会话稳定复用的 `X-Conversation-ID`、`X-Private-Data` 按账号类型（该指纹部分已在 0.6.9 回滚）。见源码包内 `docs/发布说明-0.6.7.md` 或 [Release 说明](https://github.com/jlhc1216/tools-ai/releases/tag/workbuddy2api-v0.6.7)。
- **0.6.6**（2026-12-24）：响应速度优化，无接口/schema 变更 —— SQLite WAL 下改为 `synchronous=NORMAL`（写入不再每次 fsync）、上游 HTTP 连接保活 5s→60s、Chat 流式每块只解析一次 JSON。见源码包内 `docs/发布说明-0.6.6.md` 或 [Release 说明](https://github.com/jlhc1216/tools-ai/releases/tag/workbuddy2api-v0.6.6)。
- **0.6.5**（2026-12-24）：schema v8→v9，修复 `credits_expire_at` 存成 TEXT 导致重启后 `/admin/overview`、`/admin/accounts`、`/admin/models` 全部 500；Admin Token 改常量时间比较；账号限流抖动只向上加。
- **0.6.4**（2026-12-23）：首次收录自 Joy4Fire/Workbuddy2API 的版本，schema v8。原仓库未声明开源许可证，版权归原作者所有。

> 源码包不含 `workbuddy2api/ecosystem/` 归档（那 11 个参考项目仅在仓库目录里）；解压后目录前缀为 `workbuddy2api/`，按 `README.md` 里 `uv sync && uv run workbuddy2api` 启动即可。
