<p align="center"><img src="assets/hero.gif" alt="实用工具 AI 服务" width="100%"></p>

<div align="center">

### [✦ 进入动态门户](https://jlhc1216.github.io/tools-ai/)

**动画背景 · 滚动入场 · 悬浮联动 · 搜索筛选 · 版本弹窗 · 深浅主题**

</div>

<h1 align="center">实用工具（AI 服务）</h1>
<p align="center"><strong>把安装包、源码、版本与校验值，整理成真正可检索的工具档案馆。</strong></p>

<p align="center">
[✨ 动态门户](https://jlhc1216.github.io/tools-ai/) · [🚀 下载中心](下载链接.md) · [🧩 应用目录](apps/README.md) · [📚 使用指南](guides/README.md) · [🕘 历史版本](历史版本.md) · [🛡️ 项目说明](meta/项目说明.md)
</p>

> [!TIP]
> **第一次来？** 安卓应用先进入“应用目录”看要求；只要文件就进“下载中心”；部署 WorkBuddy2API 或 NapCat 则先看对应指南。

## 从这里开始

| 入口 | 你会看到什么 | 适合谁 |
| --- | --- | --- |
| [🚀 下载中心](./下载链接.md) | 全部直链、文件大小、SHA256、所属版本 | 目标明确，直接下载 |
| [🧩 应用目录](./apps/README.md) | 每个应用的用途、平台、门槛与版本 | 先判断适不适合自己 |
| [📚 使用指南](./guides/README.md) | 安装、校验、NapCat、WorkBuddy2API 与排错 | 准备安装或部署 |
| [🕘 版本档案馆](./历史版本.md) | Operit 全版本与 WorkBuddy2API 版本演进 | 找旧版、做版本对照 |
| [🛡️ 项目说明](./meta/项目说明.md) | 归档边界、来源、许可与更新规则 | 关心安全与版权 |


## 旗舰项目

### WorkBuddy2API · 三协议 API 网关

把腾讯 WorkBuddy / CodeBuddy 的额度封装为 **OpenAI Chat、OpenAI Responses、Anthropic Messages** 三种协议，提供账号池、SQLite 用量记录和 Vue3 管理界面。当前收录 **0.6.6 / schema v9**。

| 能力 | 本项目收录内容 |
| --- | --- |
| 协议 | `/v1/chat/completions` · `/v1/responses` · `/v1/messages` |
| 账号 | 加密登录态、扫码/OAuth、多账号加权轮换、冷却与故障换号 |
| 管理 | 应用 Key、HMAC-SHA256 存储、SQLite 记录、WebUI、Host 校验 |
| 工程 | Python 3.11+ / FastAPI / httpx / SQLite；Vue3 + TypeScript 前端 |
| 入口 | [项目源码](./workbuddy2api/) · [部署指南](./guides/WorkBuddy2API-部署指南.md) · [历史版本](./workbuddy2api-历史版本.md) |


### NapCatQQ · 版本、镜像与文档归档

收录 **4.18.42** 的 Windows / Shell / Docker 资产、Ubuntu 安装脚本、离线文档与最后一版完整源码。配套的 Linux QQ `3.2.36-55539` 两行兼容补丁放在我们的 [napcat-linux-336](https://github.com/jlhc1216/napcat-linux-336) 仓库。

## 精选应用速览

| 应用 | 当前收录 | 平台 / 门槛 | 直达 |
| --- | --- | --- | --- |
| DSH Go | 2.1.0 | Android 8.0+ · arm64 | [项目页](./apps/DSH-Go.md) · [下载](https://github.com/jlhc1216/tools-ai/releases/download/dsh-go-v2.1.0/dsh-go-2.1.0-arm64.apk) |
| iDroid | 0.12.0 | Android 11+ · arm64 + LSE · 6GB+ 内存 | [项目页](./apps/iDroid.md) · [下载](https://github.com/jlhc1216/tools-ai/releases/download/idroid-v0.12.0/iDroid-v0.12.0.apk) |
| WorkBuddy | 3.13.8 | Android 7.0+ | [项目页](./apps/WorkBuddy.md) · [下载](https://github.com/jlhc1216/tools-ai/releases/download/v1.0.0/WorkBuddy-3.13.8.apk) |
| Operit | 1.12.2 | Android 8.0+ · AI Agent | [项目页](./apps/Operit.md) · [35 版档案](./历史版本.md) |
| NapCatQQ | 4.18.42 | Windows / Linux / Docker | [项目页](./apps/NapCatQQ.md) · [安装指南](./guides/NapCat-安装与版本选择.md) |


## 仓库地图

| 路径 | 职责 |
| --- | --- |
| `apps/` | 每个应用的独立介绍页：功能、要求、下载、版本与注意事项 |
| `guides/` | 安装、校验、部署、兼容性和常见故障处理 |
| `assets/` | 统一视觉资产；不参与程序运行 |
| `workbuddy2api/` | 完整项目源码、测试、前端和 ecosystem 收录 |
| `下载链接.md` | 所有 Release 资产的纯直链目录 |
| `历史版本.md` | Operit 35 个版本；另有 WorkBuddy2API 独立版本页 |


## 我们的归档规则

- **直链自有化**：下载地址统一指向 `jlhc1216` 的仓库与 Release，不用第三方下载按钮冒充自有文件。
- **正文与二进制分离**：说明、源码与视觉资产放仓库；大安装包放 Releases，避免正文膨胀。
- **每版可追溯**：Release tag、文件名、大小与 SHA256 对应；历史版本有独立索引。
- **不夸大兼容性**：硬件、系统、架构与已知限制直接写在项目页，不以“通用”掩盖门槛。

> [!IMPORTANT]
> 本仓库以搬运、归档和二次集成为主，不是各上游项目的官方发布渠道。权利与许可证边界见[项目说明](./meta/项目说明.md)。

## 更新记录

- **2026-12-27**：完成全仓库信息架构与视觉重构：应用独立页、指南中心、全资产索引、Release 说明与版本档案统一。
- **2026-12-25**：补齐 WorkBuddy2API 历史版本入口。
- **2026-12-24**：新增 iDroid 0.12.0；WorkBuddy2API 更新至 0.6.6。
- **2026-12-18**：新增 DSH Go 2.1.0。
- **2026-12-12**：建立仓库，归档 Operit 全版本、WorkBuddy 与 NapCatQQ 全套资产。
