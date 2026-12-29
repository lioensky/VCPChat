# VCPChat 退役代码与历史标本归档

本目录封存已退出运行链路、仅供安全隔离测试与历史考古核对的旧实现标本：

- [`topicsponsor-legacy.js.txt`](./topicsponsor-legacy.js.txt)：旧版 `TopicSponsor` stdio 独立进程实现封存文本。现役插件已全面收敛至 `VCPDistributedServer/Plugin/TopicSponsor/topicsponsor-service.js`（`direct` 宿主服务协议），由 `tests/topic-sponsor-retired-entry.test.cjs` 强校验旧入口保持失败关闭。
