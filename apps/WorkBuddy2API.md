<p align="center"><img src="../assets/hero.png" alt="WorkBuddy2API" width="100%"></p>

<p align="center">
[下载中心](../下载链接.md) · [应用目录](../apps/README.md) · [使用指南](../guides/README.md) · [版本档案馆](../历史版本.md) · [项目说明](../meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API

**单用户专属的 WorkBuddy API 网关**：统一输出 OpenAI Chat、OpenAI Responses 与 Anthropic Messages 三种协议。

| 项目 | 当前状态 |
| --- | --- |
| 版本 | 0.6.6 · schema v9 |
| 源码 | [仓库目录](../workbuddy2api/) |
| 源码包 | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.6/Workbuddy2API-0.6.6-source.zip) |
| 部署 | [部署指南](../guides/WorkBuddy2API-部署指南.md) |
| 历史版本 | [0.6.4 / 0.6.5 / 0.6.6](../workbuddy2api-历史版本.md) |
| 参考项目 | [ecosystem 索引](../workbuddy2api/ecosystem/README.md) |


## 0.6.6 改进重点

- SQLite WAL 下使用 `synchronous=NORMAL`，降低每次写入的同步等待。
- 上游 HTTP 连接保活从 5 秒提升至 60 秒，减少重复建连。
- Chat SSE 每个数据块只进行一次 JSON 解析，降低流式路径开销。

> [!IMPORTANT]
> 源码包不含 ecosystem 大目录；需要参考项目源码时直接浏览仓库内 ecosystem。API Key 只自己保管，不把真实 Key、登录态或数据库上传到公开仓库。
