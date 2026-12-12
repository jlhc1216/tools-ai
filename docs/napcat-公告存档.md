# NapCatQQ 上架公告（原文存档）

> 来源：予念下载站 · 更新公告 · NapCatQQ 分类
> 原文发布时间：2026-12-11 ｜ 版本：v4.18.42
> 存档时间：2026-12-12

## NapCatQQ 上架 · 支持 Ubuntu 24.04

**发布 · v4.18.42**　2026-12-11

- 上游 GitHub 仓库已删库，本站采用社区归档镜像 XingYunStar/NapCatQQ 的 v4.18.42 发行产物
- 提供 Ubuntu 24.04 一键安装脚本：自动装 Docker、断点续传拉镜像、校验 sha256、docker load
- Docker 镜像自带 Linux QQ 与全部依赖，绕开已失效的 QQ 官方 deb 直链
- 支持 amd64 与 arm64；WebUI 6099，OneBot HTTP 3000 / 正向 WS 3001
- 另附 34MB Shell 包与官方 sha256 校验文件，供高级用户自行搭配
- Docker 镜像（amd64/arm64，共约 1.1GB）已完整下载并托管到本站，安装脚本优先从本站拉取，无需外网网关；sha256 校验通过。

---

## 公告提到的文件对照

| 公告所述 | 本仓库对应文件 |
| --- | --- |
| Ubuntu 24.04 一键安装脚本 | `napcat-install-ubuntu-24.04.zip`（内含 `install-ubuntu-24.04.sh` 与安装说明） |
| Docker 镜像 amd64 | `napcat-docker-v4.18.42-amd64.tar`（583.9 MB） |
| Docker 镜像 arm64 | `napcat-docker-v4.18.42-arm64.tar`（569.9 MB） |
| 34MB Shell 包 | `napcat-shell-v4.18.42.zip` |
| 官方 sha256 校验文件 | `napcat-docker-v4.18.42-amd64.tar.sha256`、`napcat-docker-v4.18.42-arm64.tar.sha256` |

安装步骤见 [`napcat-ubuntu-安装指引.md`](./napcat-ubuntu-安装指引.md)。
