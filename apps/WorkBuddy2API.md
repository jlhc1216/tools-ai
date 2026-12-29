<p align="center"><img src="../assets/hero-ultra.gif" alt="WorkBuddy2API" width="100%"></p>

<p align="center">
[下载中心](../下载链接.md) · [应用目录](../apps/README.md) · [使用指南](../guides/README.md) · [版本档案馆](../历史版本.md) · [项目说明](../meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API

**单用户专属的 WorkBuddy API 网关**：统一输出 OpenAI Chat、OpenAI Responses 与 Anthropic Messages 三种协议。

| 项目 | 当前状态 |
| --- | --- |
| 版本 | 0.6.9 · schema v9 |
| 源码 | [仓库目录](../workbuddy2api/) |
| 源码包 | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.9/WorkBuddy2API-0.6.9-source.zip) |
| 部署 | [部署指南](../guides/WorkBuddy2API-部署指南.md) |
| 历史版本 | [0.6.4 / 0.6.5 / 0.6.6 / 0.6.7 / 0.6.8 / 0.6.9](../workbuddy2api-历史版本.md) |
| 参考项目 | [ecosystem 索引](../workbuddy2api/ecosystem/README.md) |


## 0.6.9 改进重点

- 回滚 0.6.7 的官方客户端指纹伪装：移除 OpenAI Node SDK `X-Stainless-*` 指纹头、`X-Agent-Purpose/Runtime`、`X-Department-Info`、`X-Conversation-ID`。
- `X-Private-Data` 恢复固定 `false`；三个请求 ID 恢复共用同一个每请求 32 位 hex；`Accept` 恢复为常规值。
- 保留 0.6.7 的连接稳定性（快速失败同号重试、自动换号、代理热更新）与 0.6.8 的签到假阳性修复。
- 回归测试 614 项通过，无接口和数据库结构变更。

> [!IMPORTANT]
> 源码包不含 ecosystem 大目录；需要参考项目源码时直接浏览仓库内 ecosystem。API Key 只自己保管，不把真实 Key、登录态或数据库上传到公开仓库。
