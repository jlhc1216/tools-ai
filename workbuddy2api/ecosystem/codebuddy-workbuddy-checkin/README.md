# CodeBuddy & WorkBuddy Checkin · AI 账号批量管理签到面板

> 面向 CodeBuddy / WorkBuddy 账号的**批量 API Key 管理**与**每日自动签到**面板

本项目是一个集 **批量账号密钥管理、每日自动签到、用量监控、封禁检测** 于一体的 Web 管理面板。通过浏览器自动化（Puppeteer/Playwright 风格）模拟真实用户登录并完成每日签到，同时集中管理各账号的 `ck_` 开头 API Key（可对接 NEW API 等上游网关），并提供直观的可视化面板，帮助你对所有托管账号的运行状态与额度用量一目了然。

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Python](https://img.shields.io/badge/Python-3.9+-green.svg)
![Node](https://img.shields.io/badge/Node.js-18+-green.svg)

---

## ✨ 核心功能

- **每日自动签到**：定时（默认每天 05:00）批量执行签到任务，支持 `TARGET_ACCOUNT` 环境变量指定单个账号或全量轮询
- **多账号密钥管理**：批量导入 CodeBuddy / WorkBuddy 账号的 Cookie / API Key，统一生成与托管 `ck_` 开头密钥、按序签到，自动记录每个账号的历史签到结果
- **用量监控面板**：实时展示各账号的额度使用情况（本月 / 昨日用量），自动刷新用量快照
- **封禁检测**：后台定期探测账号 API Key 的有效性，自动标记被封禁账号并暂停其签到
- **账号环境隔离**：支持为不同账号配置独立的环境（浏览器指纹 / 代理），降低关联风险
- **登录风险控制**：内置登录风险状态机，异常登录自动熔断，保护账号安全
- **Web 管理界面**：零依赖纯静态前端（`panel/index.html`），无需构建，开箱即用
- **OpenAPI 兼容**：内置轻量代理能力，可对接 NEW API 等上游网关

## 🛠 技术栈

| 层 | 技术 |
|---|---|
| 后端 | Python 3.9+（标准库 `http.server`，零第三方依赖） |
| 前端 | 原生 HTML + CSS + JavaScript（无构建步骤） |
| 浏览器自动化 | Node.js 18+ + Puppeteer（无头 Chromium） |
| 运行环境 | 支持裸机 / Docker / OpenWrt 等 Linux 环境 |

## 📁 目录结构

```
wb-checkin/
├── panel/                  # Web 管理面板（后端 + 前端）
│   ├── wb_panel.py         # 面板主程序（HTTP 服务 + 调度 + 自动化编排）
│   └── index.html          # 前端页面（单文件，无构建）
├── data/                   # 运行数据目录（运行时自动创建，勿提交敏感数据）
│   └── .gitkeep
├── fonts/                  # 面板 UI 字体资源
├── wb_checkin.js           # 每日签到工作器（Node.js / Puppeteer）
├── wb_oauth.js             # OAuth 登录流程脚本
├── wb_phone_login.js       # 手机号验证码登录脚本
├── wb_login_interactive.js # 交互式登录辅助脚本
├── wb_profile_refresh.js   # 账号资料 / 用量刷新脚本
├── wb_genkey.js            # API Key 生成脚本
├── batch_login_runner.py   # 批量登录执行器
├── stealth.js              # 浏览器指纹反检测增强脚本
├── Dockerfile              # Docker 镜像构建文件
├── package.json            # Node 依赖声明
└── README.md               # 本文档
```

## ⚙️ 运行环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Python | 3.9+ | 面板后端，仅使用标准库 |
| Node.js | 18+ | 签到工作器 / 浏览器自动化 |
| Chromium | 与 Puppeteer 匹配版本 | 由 `npx puppeteer browsers install chrome` 安装 |
| 系统 | Linux（推荐）/ macOS / Windows WSL | 已实测 OpenWrt / Debian / Docker |

## 🚀 本地启动

### 1. 准备依赖

```bash
# Python（可选：为面板创建虚拟环境）
python3 --version

# Node.js 与 Puppeteer
npm install
npx puppeteer browsers install chrome
```

### 2. 启动面板

```bash
# 默认端口 8092，监听 0.0.0.0
python3 panel/wb_panel.py

# 自定义安装目录 / 端口
WB_INSTALL_DIR=/path/to/wb-checkin python3 panel/wb_panel.py
```

启动后访问 **http://localhost:8092** 打开管理面板。

### 3. 首次使用

1. 打开面板 → 进入「账号管理」，添加你的账号（Cookie 或 API Key）
2. 在「环境配置」中为账号设置独立浏览器环境（可选，推荐）
3. 等待每日 05:00 自动签到，或点击面板上的「立即签到」手动触发

## 📦 部署说明

- **Docker 部署**：`docker build -t wb-checkin .` 后运行，详见 [DEPLOY.md](DEPLOY.md)
- **OpenWrt / 裸机部署**：详见 [DEPLOY.md](DEPLOY.md)，包含 systemd / init.d 自启动、定时任务配置示例
- **对接 NEW API 等网关**：将面板生成的 `ck_` 开头的 API Key 配置到上游网关渠道，即可统一管理用量

## 📸 界面截图

| 总览仪表盘 | API 密钥管理 |
| :---: | :---: |
| ![总览仪表盘](screenshots/dashboard.png) | ![API 密钥管理](screenshots/key-management.png) |

> 截图基于演示数据渲染，实际界面以部署后为准。

## 📄 开源许可证

本项目基于 [MIT License](LICENSE) 开源。

```
MIT License

Copyright (c) 2026 codebuddy-workbuddy-checkin contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 🤝 贡献指南

欢迎任何形式的贡献！参与方式：

1. **Fork** 本仓库并创建你的分支：`git checkout -b feature/your-feature`
2. **提交** 你的改动：`git commit -m 'feat: add some feature'`
3. **推送** 到你的分支：`git push origin feature/your-feature`
4. 在 GitHub 上发起 **Pull Request**，并简要描述改动内容与动机

### 开发约定

- Python 代码遵循 [PEP 8](https://peps.python.org/pep-0008/)，JS 使用 2 空格缩进
- 新增功能请同步更新 `README.md` 与 `DEPLOY.md` 相关章节
- 提交信息建议遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范
- 涉及账号安全的功能，请务必在 PR 描述中说明安全影响

### 报告问题

使用 [GitHub Issues](https://github.com/) 报告 Bug 或功能建议时，请包含：

- 运行环境（OS / Python / Node 版本）
- 复现步骤与期望行为
- 相关日志片段（注意脱敏，勿包含真实 Cookie / API Key）

---

## ⚠️ 免责声明

本项目仅供学习与技术交流使用。请遵守目标平台的服务条款，**禁止**将本项目用于任何商业用途或违反服务条款的行为。使用本项目产生的任何风险与后果由使用者自行承担。
