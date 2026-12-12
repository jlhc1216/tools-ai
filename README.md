# 实用工具 / AI 资源库

日常用得上的实用工具与 AI 相关程序，安装包均为原始文件，按需自取。

## 内容清单

| 名称 | 版本 | 平台 | 文件 | 说明 |
| --- | --- | --- | --- | --- |
| WorkBuddy | 3.13.8 | Android 7.0+ | `WorkBuddy-3.13.8.apk`（117 MB） | 安卓客户端，取自官方发布页 [Hy-ou/workbuddy-agent-apk](https://github.com/Hy-ou/workbuddy-agent-apk) |
| NapCatQQ | 4.18.42 | Ubuntu 24.04 | `napcat-install-ubuntu-24.04.zip` | Ubuntu 一键安装包（脚本 + 说明） |
| NapCatQQ | 4.18.42 | 通用 | `napcat-shell-v4.18.42.zip`（35 MB） | Shell 通用包，需另外安装 NTQQ |
| NapCatQQ | 4.18.42 | Docker amd64 | `napcat-docker-v4.18.42-amd64.tar`（584 MB） | 已打包镜像，`docker load` 即用 |
| NapCatQQ | 4.18.42 | Docker arm64 | `napcat-docker-v4.18.42-arm64.tar`（570 MB） | 同上，ARM 架构 |
| NapCatQQ | 4.18.42 | 通用 | `NapCat.Framework.zip`（36 MB） | LiteLoaderQQNT 插件包 |
| NapCatQQ | 4.18.42 | Windows | `NapCat.Shell.Windows.Node.zip`（119 MB） | Windows Node 运行包 |
| NapCatQQ | 4.18.42 | Windows | `NapCat.Shell.Windows.OneKey.zip`（1 MB） | Windows 一键安装器 |

> NapCatQQ 是基于 NTQQ 的 QQ 机器人协议端，提供 WebUI 与 OneBot 11 接口，可对接 AstrBot / Koishi / NoneBot。

## 文档

- [`docs/napcat-ubuntu-安装指引.md`](./docs/napcat-ubuntu-安装指引.md) — NapCatQQ Ubuntu 24.04 安装说明（原站指引存档）
- [`docs/napcat-公告存档.md`](./docs/napcat-公告存档.md) — NapCatQQ 上架公告原文存档
- [`docs/napcat-install-ubuntu-24.04.sh`](./docs/napcat-install-ubuntu-24.04.sh) — 一键安装脚本

## 下载方式

文件体积较大，统一放在 **Releases** 页，点进对应版本下载即可；校验值见版本说明。

### 校验

```bash
# Docker 镜像
sha256sum -c napcat-docker-v4.18.42-amd64.tar.sha256

# APK
md5sum WorkBuddy-3.13.8.apk   # 3952ffa70bcc56d8258810ea8c25357a
```

## 说明

- 本仓库只做搬运与归档，安装包版权归各自作者所有；
- 安卓安装包安装时需允许「安装未知来源应用」；
- Docker 镜像导入：`docker load -i napcat-docker-v4.18.42-amd64.tar`。

## 更新记录

- 2026-12-12：创建仓库，收录 WorkBuddy 3.13.8 与 NapCatQQ 4.18.42 全套。
