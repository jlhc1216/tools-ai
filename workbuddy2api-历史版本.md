<p align="center"><img src="assets/hero.png" alt="WorkBuddy2API 版本档案馆" width="100%"></p>

<p align="center">
[下载中心](下载链接.md) · [应用目录](apps/README.md) · [使用指南](guides/README.md) · [版本档案馆](历史版本.md) · [项目说明](meta/项目说明.md)
</p>

> 本页所有下载均落在 **jlhc1216 自己的仓库**；版本、体积、SHA256 与 Release 状态以 GitHub 当前资产为准。
# WorkBuddy2API 版本档案馆

| 版本 | 大小 | 源码包 | SHA256 |
| --- | --- | --- | --- |
| 0.6.6 | 1.3 MB | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.6/Workbuddy2API-0.6.6-source.zip) | `2a1750f887042a5010cedde11e2484224a647ed3ea7ee9f02c54c11f8cc50749` |
| 0.6.5 | 1.3 MB | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.5/Workbuddy2API-0.6.5-source.zip) | `14ff9a40f302d56ac895174e309f6b5e116cef9fd36161dd7585f502f1eed5fd` |
| 0.6.4 | 1.3 MB | [下载](https://github.com/jlhc1216/tools-ai/releases/download/workbuddy2api-v0.6.4/Workbuddy2API-0.6.4-source.zip) | `f098336a23474f051c2e5682e3a510b0cfb2e4f6aae8935aa68965367d227440` |


## 版本演进

- **0.6.6**：性能优化——SQLite WAL 下 `synchronous=NORMAL`、上游连接保活 60 秒、Chat SSE 单块一次 JSON 解析。
- **0.6.5**：schema v9——`credits_expire_at` 迁移为 REAL，修复重启后管理端 500；Admin Token 常量时间比较；限流抖动只向上。
- **0.6.4**：本仓库首个完整归档版本，含三协议网关、账号池、管理 WebUI 与测试。

[返回项目介绍](./apps/WorkBuddy2API.md) · [浏览完整源码](./workbuddy2api/) · [部署指南](./guides/WorkBuddy2API-部署指南.md)
