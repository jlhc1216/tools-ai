# WB Checkin Panel · 部署文档

本指南覆盖 **Docker**、**Linux 裸机**、**OpenWrt 旁路由** 三种主流部署方式，并包含自启动、定时任务、反向代理与常见问题。

---

## 目录

1. [部署架构总览](#1-部署架构总览)
2. [前置要求](#2-前置要求)
3. [方式一：Docker 部署（推荐）](#3-方式一docker-部署推荐)
4. [方式二：Linux 裸机部署](#4-方式二linux-裸机部署)
5. [方式三：OpenWrt 部署](#5-方式三openwrt-部署)
6. [配置说明](#6-配置说明)
7. [自启动配置](#7-自启动配置)
8. [定时签到任务](#8-定时签到任务)
9. [反向代理与 HTTPS](#9-反向代理与-https)
10. [升级与备份](#10-升级与备份)
11. [常见问题（FAQ）](#11-常见问题faq)

---

## 1. 部署架构总览

```
┌─────────────────────────────────────────────────────────┐
│                      部署主机                            │
│  ┌──────────────┐    ┌──────────────────────────────┐   │
│  │ wb_panel.py  │    │ Node.js 工作器（按需拉起）      │   │
│  │ HTTP :8092   │───▶│ wb_checkin.js / wb_oauth.js  │   │
│  │ 调度+编排     │    │  + Puppeteer 无头 Chromium    │   │
│  └──────┬───────┘    └──────────────────────────────┘   │
│         │ data/ (JSON 数据文件)                          │
│         ▼                                                 │
│  ┌──────────────┐                                        │
│  │ 浏览器访问面板 │                                       │
│  └──────────────┘                                        │
└─────────────────────────────────────────────────────────┘
```

- **面板进程**：`panel/wb_panel.py`，Python 标准库 HTTP 服务，监听 `0.0.0.0:8092`
- **工作器**：签到 / 登录 / 刷新等任务由面板按需调用 Node.js 脚本执行
- **数据目录**：`data/`（Cookie、API Key、用量历史、日志），部署时请务必挂载到持久化存储

## 2. 前置要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Linux x86_64 / aarch64（Docker 方式无系统限制） |
| Python | ≥ 3.9（裸机方式必需） |
| Node.js | ≥ 18（裸机方式必需） |
| Docker | ≥ 20.10（Docker 方式必需） |
| 磁盘 | ≥ 2GB（含 Chromium 浏览器） |
| 内存 | ≥ 1GB 空闲内存（面板常驻约 100MB，签到瞬间 Chromium 峰值约 500MB） |
| 网络 | 能访问目标站点（如 https://www.codebuddy.cn），如有代理需在面板中配置 |

## 3. 方式一：Docker 部署（推荐）

### 3.1 构建镜像

```bash
cd wb-checkin
docker build -t wb-checkin:latest .
```

### 3.2 运行容器

```bash
# 创建数据目录
mkdir -p /opt/wb-checkin/data

# 启动容器（宿主机 8092 → 容器 8092）
docker run -d --name wb-checkin \
  --restart unless-stopped \
  -p 8092:8092 \
  -v /opt/wb-checkin/data:/app/data \
  wb-checkin:latest
```

> **注意**：容器内必须包含 Chromium 与 Node 运行时。若基础镜像未内置，请参考 [Dockerfile](../Dockerfile) 补充安装，或在构建时执行 `npx puppeteer browsers install chrome`。

### 3.3 查看日志

```bash
docker logs -f wb-checkin
```

### 3.4 验证

```bash
curl http://127.0.0.1:8092/api/status
# 或浏览器访问 http://<服务器IP>:8092
```

## 4. 方式二：Linux 裸机部署

### 4.1 安装依赖（以 Debian/Ubuntu 为例）

```bash
# Python 3.9+
sudo apt update && sudo apt install -y python3 python3-pip

# Node.js 18+（建议用官方源）
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt install -y nodejs

# 安装系统依赖（Chromium 运行库）
sudo apt install -y libnss3 libatk1.0-0 libatk-bridge2.0-0 \
  libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
  libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 \
  libcairo2 libnspr4 libx11-xcb1 fonts-liberation
```

### 4.2 部署项目

```bash
# 将项目放到 /opt 下
sudo mkdir -p /opt/wb-checkin
sudo cp -r wb-checkin/* /opt/wb-checkin/
cd /opt/wb-checkin

# 安装 Node 依赖并下载 Chromium
npm install
npx puppeteer browsers install chrome

# 创建数据目录
mkdir -p data
```

### 4.3 启动面板

```bash
cd /opt/wb-checkin
python3 panel/wb_panel.py
```

访问 `http://<服务器IP>:8092` 验证。

## 5. 方式三：OpenWrt 部署

OpenWrt 使用 BusyBox 环境，建议满足以下条件：

### 5.1 检查固件能力

```bash
# 需要 opkg 可安装 python3、node 或已有 entware
opkg list-installed | grep -E 'python3|node'
```

若固件无 python3/node，建议：
- 使用带 entware 的固件（如 OpenWrt + Entware）
- 或改用 **Docker 方式**（需固件支持 dockerd）

### 5.2 部署

```bash
mkdir -p /mnt/sata6-4/wb-checkin          # 示例：数据盘路径，按实际调整
cd /mnt/sata6-4/wb-checkin
# 上传项目文件（scp / 优盘均可）

npm install --production
npx puppeteer browsers install chrome     # 若 aarch64 固件需安装 arm64 版 Chromium

# 启动
nohup python3 panel/wb_panel.py > data/wb_panel.log 2>&1 &
```

> 推荐将 `data/` 放到数据盘（如 `/mnt/sata6-4`），避免固件升级丢失。

## 6. 配置说明

### 6.1 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WB_INSTALL_DIR` | 项目根目录（自动探测） | 安装根目录，覆盖后 data/ 与脚本均从该目录读取 |
| `TARGET_ACCOUNT` | 无（全量） | 签到工作器专用：指定账号序号（如 `0`）只签到该账号 |
| `PORT` | 8092（代码内常量） | 面板监听端口（修改需编辑 `panel/wb_panel.py`） |

### 6.2 面板内置配置（编辑 `panel/wb_panel.py` 配置段）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `CHECKIN_SCHEDULE_HOUR` | `5` | 每日自动签到时刻（24h 制，UTC+8） |
| `PROFILE_REFRESH_INTERVAL` | — | 用量/资料后台刷新间隔（秒） |
| `BAN_CHECK_INTERVAL` | — | 封禁探测间隔（秒） |
| `TZ_OFFSET` | `8` | 展示时区（UTC+8） |
| `MAX_JSON_BODY_BYTES` | 1MB | API 请求体上限 |

### 6.3 数据目录说明（`data/`）

| 文件 | 说明 | 敏感 |
|---|---|---|
| `wb_cookies.json` | 各账号登录 Cookie | ⚠️ 高 |
| `api_keys.json` | 各账号 API Key（`ck_` 开头） | ⚠️ 高 |
| `account_environments.json` | 账号环境指纹配置 | ⚠️ 中 |
| `usage_history.json` | 用量历史（45 天滚动） | 低 |
| `checkin_history.json` | 签到历史记录 | 低 |
| `banned_accounts.json` | 封禁账号列表 | 低 |
| `wb_checkin.log` | 运行日志 | 中（可能含账号名） |

> ⚠️ **`data/` 目录已被 `.gitignore` 排除，切勿提交到公开仓库。**

## 7. 自启动配置

### 7.1 systemd（Debian/Ubuntu 等）

创建 `/etc/systemd/system/wb-checkin.service`：

```ini
[Unit]
Description=WB Checkin Panel
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/wb-checkin
ExecStart=/usr/bin/python3 /opt/wb-checkin/panel/wb_panel.py
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

启用并启动：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now wb-checkin
sudo systemctl status wb-checkin
```

### 7.2 OpenWrt init.d

创建 `/etc/init.d/wb-panel`：

```sh
#!/bin/sh /etc/rc.common
START=99
STOP=10
USE_PROCD=1

start_service() {
    procd_open_instance
    procd_set_param command /usr/bin/python3
    procd_append_param command /mnt/sata6-4/wb-checkin/panel/wb_panel.py
    procd_set_param respawn 3600 5 5
    procd_set_param stdout 1
    procd_set_param stderr 1
    procd_close_instance
}
```

```bash
chmod +x /etc/init.d/wb-panel
/etc/init.d/wb-panel enable
/etc/init.d/wb-panel start
```

## 8. 定时签到任务

面板内置调度器已默认在每天 05:00 自动签到。若需改用系统 cron（如面板异常时兜底），可添加：

```bash
# crontab -e
0 5 * * * cd /opt/wb-checkin && node wb_checkin.js >> data/wb_checkin.log 2>&1
```

## 9. 反向代理与 HTTPS

### Nginx 示例

```nginx
server {
    listen 443 ssl;
    server_name checkin.example.com;
    ssl_certificate     /etc/nginx/ssl/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8092;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}
```

## 10. 升级与备份

### 备份（建议每日）

```bash
# 仅备份数据（排除日志）
tar -czf wb-checkin-data-$(date +%Y%m%d).tar.gz -C /opt/wb-checkin data --exclude='*.log'
```

### 升级

```bash
# 1. 备份数据
# 2. 替换代码（保留 data/）
cd /opt/wb-checkin && git pull   # 若以 git 方式部署
# 3. 重启服务
sudo systemctl restart wb-checkin
```

## 11. 常见问题（FAQ）

**Q1：启动报 `ModuleNotFoundError`？**
A：面板仅用 Python 标准库，确认 Python ≥ 3.9；若提示第三方模块，检查是否误装于系统 Python。

**Q2：签到失败，日志提示找不到 Chromium？**
A：执行 `npx puppeteer browsers install chrome`；或设置环境变量 `PUPPETEER_EXECUTABLE_PATH=/path/to/chrome`。

**Q3：端口被占用？**
A：修改 `panel/wb_panel.py` 中 `PORT = 8092` 为其他端口后重启。

**Q4：OpenWrt 上 Node 内存不足？**
A：签到脚本前加 `NODE_OPTIONS=--max-old-space-size=256` 限制内存；或错峰签到（`TARGET_ACCOUNT` 分批）。

**Q5：账号被误判封禁？**
A：检查 `data/banned_accounts.json`，确认后可在面板中移除该账号的封禁标记；同时检查代理/环境配置是否触发风控。

**Q6：如何对接 NEW API / one-api 网关？**
A：在面板「账号管理」中生成账号的 `ck_` API Key，将 Key 填入网关的渠道配置（上游地址指向目标站点 API），即可通过网关统一管理该账号的模型用量。

---

> 📌 更多信息请参阅根目录 [README.md](../README.md)。
