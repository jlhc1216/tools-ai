<p align="center"><img src="../assets/hero-ultra.gif" alt="WorkBuddy2API" width="100%"></p>

<p align="center">
[下载中心](../下载链接.md) · [应用目录](../apps/README.md) · [使用指南](../guides/README.md) · [版本档案馆](../历史版本.md) · [项目说明](../meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API

**单用户专属的 WorkBuddy API 网关**：统一输出 OpenAI Chat、OpenAI Responses 与 Anthropic Messages 三种协议。

| 项目 | 当前状态 |
| --- | --- |
| 版本 | 0.7.0 · schema v9 |
| 源码 | [仓库目录](../workbuddy2api/) |
| 源码包 | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.7.0/WorkBuddy2API-0.7.0-source.zip) |
| 部署 | [部署指南](../guides/WorkBuddy2API-部署指南.md) |
| 历史版本 | [0.6.4 / 0.6.5 / 0.6.6 / 0.6.7 / 0.6.8 / 0.6.9 / 0.7.0](../workbuddy2api-历史版本.md) |
| 参考项目 | [ecosystem 索引](../workbuddy2api/ecosystem/README.md) |


## 0.7.0 改进重点

- 上游返回 401 时先强制刷新一次 token，并用新 token 自动重试一次；并发请求只刷新一次。
- 任意 401（含 APISIX HTML 401、`Session has been revoked`、12153）统一归类 `session_dead`，自动停用账号并记录原因。
- 三协议流式/非流式不再把账号失效透传成 401，改为 503 `account_session_expired`，明确提示重新扫码登录。
- 保持 0.6.9 回滚指纹伪装后的身份头，保留 0.6.7 连接稳定性与 0.6.8 签到修复。
- 回归测试 623 项通过，无接口和数据库结构变更。

> [!IMPORTANT]
> 如果上游返回 `refresh token revoked`，说明登录态已彻底失效，需要重新扫码登录；建议在网关自己的 WebUI 上单独扫码登录，不要把桌面客户端 auth 文件复制给网关后还让桌面端继续使用同一账号。
