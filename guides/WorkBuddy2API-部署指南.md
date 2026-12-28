<p align="center"><img src="../assets/hero-ultra.gif" alt="WorkBuddy2API 部署" width="100%"></p>

<p align="center">
[下载中心](../下载链接.md) · [应用目录](../apps/README.md) · [使用指南](../guides/README.md) · [版本档案馆](../历史版本.md) · [项目说明](../meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API 部署指南

## 启动

```bash
cd workbuddy2api
uv sync
uv run workbuddy2api
# 默认 http://127.0.0.1:8787
# 或：docker compose up
```

首次启动自动建库。打开 WebUI，在“账号”页添加本地登录态或扫码/OAuth 登录；在“应用”页创建 `sk-...` 应用 Key。

## 三种协议

| 协议 | 端点 |
| --- | --- |
| OpenAI Chat | `/v1/chat/completions` |
| OpenAI Responses | `/v1/responses` |
| Anthropic Messages | `/v1/messages` |

请求使用 `Authorization: Bearer sk-...`。上游统一转换为腾讯 `/v2/chat/completions`，支持流式、非流式、tools 与 `reasoning_content`。

## 上线前检查

- 只监听需要开放的地址；公网部署时额外配置 TLS、访问控制与防火墙。
- 管理 Token 使用足够随机的新值，不复用其他服务密码。
- 不提交 `.env`、auth 文件、SQLite 数据库或真实 `sk-...`。
- 多账号只使用自己有权使用的账号；理解额度、频率与上游服务条款。
- 详细配置以 [`.env.example`](../workbuddy2api/.env.example) 和[项目 README](../workbuddy2api/README.md) 为准。

> 网关是协议适配与账号调度层，**不是模型本体，也不会生成免费额度**。
