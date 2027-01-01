<p align="center"><img src="../assets/hero-ultra.gif" alt="WorkBuddy2API" width="100%"></p>

<p align="center">
[下载中心](../下载链接.md) · [应用目录](../apps/README.md) · [使用指南](../guides/README.md) · [版本档案馆](../历史版本.md) · [项目说明](../meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API

**单用户专属的 WorkBuddy API 网关**：统一输出 OpenAI Chat、OpenAI Responses 与 Anthropic Messages 三种协议。

| 项目 | 当前状态 |
| --- | --- |
| 版本 | 0.6.4 · schema v8（仅保留此版本） |
| 源码 | [仓库目录](../workbuddy2api/) |
| 源码包 | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.4/WorkBuddy2API-0.6.4-source.zip) |
| 部署 | [部署指南](../guides/WorkBuddy2API-部署指南.md) |
| 历史版本 | 仅保留 0.6.4，其余版本已移除（[版本存档](../workbuddy2api-历史版本.md)） |
| 参考项目 | [ecosystem 索引](../workbuddy2api/ecosystem/README.md) |


## 0.6.4 版本说明

- 首次收录自 Joy4Fire/Workbuddy2API 的原始版本，schema v8，兼容旧数据库。
- 修复 Docker bridge 部署下设置 `ADMIN_TOKEN` 后，局域网 IP / 域名 / IPv6 无法打开 WebUI 与静态资源的问题；`/admin/*` 仍严格校验 Token。
- 未设置 `ADMIN_TOKEN` 时继续只允许回环 Host，保留 DNS rebinding 防护。
- `docker-compose.yml` 会从宿主机环境变量或 `.env` 自动透传 `ADMIN_TOKEN`。
- 完整 574 项测试通过；当前仓库只保留这一版源码，0.6.5～0.7.0 已从 Releases、标签与源码目录移除。

> [!NOTE]
> 0.6.4 为原版行为，不包含后续版本加入的签到修复、连接重试或 401 错误映射；如使用中遇到上游登录态失效，请以重新扫码登录为主。
