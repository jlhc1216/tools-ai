> 本文件为原站《NapCatQQ v4.18.42 — Ubuntu 24.04 安装说明》的镜像存档。
> 原文中的下载地址指向原站，本仓库已把全部安装包同步到 **Releases → v4.18.42**，可直接对应下载：
> `napcat-install-ubuntu-24.04.zip`、`napcat-docker-v4.18.42-amd64.tar`、`napcat-docker-v4.18.42-arm64.tar`、
> `napcat-shell-v4.18.42.zip`、`NapCat.Framework.zip`、`NapCat.Shell.Windows.Node.zip`、`NapCat.Shell.Windows.OneKey.zip`。
> 脚本里的下载地址仍指向原站，若原站失效，请改用本仓库 Release 里的同名文件手动 `docker load`。

# NapCatQQ v4.18.42 — Ubuntu 24.04 安装说明

NapCatQQ 是基于 NTQQ 的 OneBot 11 协议端，可对接 AstrBot / Koishi / NoneBot 等机器人框架。
上游 GitHub 仓库已删库，本站使用社区归档镜像 `XingYunStar/NapCatQQ` 的 v4.18.42 发行产物。

## 版本

- 版本：v4.18.42（发布于 2026-11-12）
- 归档源：https://github.com/XingYunStar/NapCatQQ/releases/tag/v4.18.42
- 协议：OneBot 11

## 如何在 Ubuntu 24.04 上安装（推荐：Docker 方式）

Docker 镜像自带 Linux QQ 与全部依赖，不依赖已失效的 QQ 官方 deb 直链，是 24.04 上最稳的方式。

### 一键安装

```bash
wget http://<本站>/download/napcat/napcat-install-ubuntu-24.04.zip
unzip napcat-install-ubuntu-24.04.zip
bash install-ubuntu-24.04.sh
```

（安装脚本单独放会被网关 WAF 拦截，所以打包成 zip 提供。）

脚本会：安装 Docker → 从**本站**断点续传下载镜像 tar（约 580MB）→ 校验 sha256 → `docker load` 导入。
本站下载失败时自动切 gh 加速镜像兜底。中断后重跑脚本会用 `curl -C -` 续传，不用重新下。

ARM 机器：`ARCH=arm64 bash install-ubuntu-24.04.sh`

### 启动

```bash
sudo docker run -d --name napcat --restart unless-stopped \
  -p 6099:6099 -p 3000:3000 -p 3001:3001 \
  -v "$PWD/config:/app/napcat/config" \
  -v "$PWD/QQ:/app/.config/QQ" \
  mlikiowa/napcat-docker:v4.18.42
```

浏览器打开 `http://<本机IP>:6099/webui` 扫码登录。OneBot HTTP=3000，正向 WS=3001。

### 手动下载镜像（可选）

| 架构 | 镜像 tar | sha256 |
|---|---|---|
| amd64 | `napcat-docker-v4.18.42-amd64.tar` (583.9 MB) | `85e3fd02...df7c` |
| arm64 | `napcat-docker-v4.18.42-arm64.tar` (569.9 MB) | `0d145948...954d` |

本站已完整托管镜像（推荐，快且稳，无需外网）：
```
https://a80ca4868700257ff.app.workbuddy.host/download/napcat/napcat-docker-v4.18.42-amd64.tar
https://a80ca4868700257ff.app.workbuddy.host/download/napcat/napcat-docker-v4.18.42-arm64.tar
```
备用加速源（本站不可用时才用）：
```
https://ghfast.top/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar
https://gh-proxy.com/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar
```
下载后：`docker load -i napcat-docker-v4.18.42-amd64.tar`

## 轻量 Shell 包（高级用户）

本站提供 `napcat-shell-v4.18.42.zip`（34MB），内含 NapCat 内核 + WebUI + Linux x64/arm64 原生模块。
但它**不含 Linux QQ 本体**，需自行安装与其匹配的 QQ（≥40768）并放置到对应目录，配置较繁琐。
普通用户请优先用上面的 Docker 方式。

## 校验

Shell 包 sha256：`02e5ff0f79916c1e04c81c1b4590056406fb4293f1f1300c955e71fd08b2829d`

## 提示

- 第三方协议端可能触发平台风控，建议使用独立 QQ 小号测试。
- 归档版本不再更新，仅保留历史产物。
