# WorkBuddy2API 历史版本

当前仅保留 **0.6.4** 一个版本；0.6.5～0.7.0 的 Release、标签、源码包与源码改动已全部移除。`workbuddy2api/` 目录与唯一源码包均为 0.6.4（schema v8）。

| 版本 | 大小 | schema | 源码包 | SHA256 |
| --- | --- | --- | --- | --- |
| 0.6.4（唯一保留） | 1.3 MB | v8 | [WorkBuddy2API-0.6.4-source.zip](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.4/WorkBuddy2API-0.6.4-source.zip) | `f098336a23474f051c2e5682e3a510b0cfb2e4f6aae8935aa68965367d227440` |

## 版本说明

- **0.6.4**（2026-12-23）：首次收录自 Joy4Fire/Workbuddy2api 的版本，schema v8。修复 Docker bridge 部署下设置 `ADMIN_TOKEN` 后局域网 IP / 域名 / IPv6 无法打开 WebUI 与静态资源的问题；`docker-compose.yml` 自动透传 `ADMIN_TOKEN`；574 项测试通过。原仓库未声明开源许可证，版权归原作者所有。

> 源码包不含 `workbuddy2api/ecosystem/` 归档（11 个参考项目仅在仓库目录里）；解压后目录前缀为 `workbuddy2api/`，按 `README.md` 里 `uv sync && uv run workbuddy2api` 启动即可。
