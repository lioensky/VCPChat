# VDesktop V2 桌面组件常驻与遮挡冻结运行时

基线 d5d48a42。Phase 0–3 只管显示和任务生命周期，不接工具执行。开发区构建 `npm run build:visibility`，自动发布到 `Desktopmodules/bin/win32-x64/vcp_visibility.exe`，Windows 安装包通过 asarUnpack 保留该相对路径。缺文件、非 Windows、环境变量 VCP_NO_VISIBILITY=1 时只保留页面级冻结。运行区未部署。开关沿用 visibilityFreezerEnabled。

## 边界
- 只读单独进程。仅 WinEvent OUTOFCONTEXT；不监听输入、不发送窗口消息、不注入、不采集内容。父进程管道 EOF/窗口关闭退出。默认无逐事件日志。独立消息泵和低优先级计算线程，位置事件通过关注掩码置脏。移动开始撤销区域；移动结束再算，漏结束时保守不冻结。程序化移动合并（150ms），5s 纠偏，非空区域续租，12s 不续租清空，连续三次超过 12ms 熔断。主进程仅传变化的几何数组。原生 hook 故障不应成为桌面运行前提。
- 物理客户区映射 CSS，尺寸不一致时退出判定。只取目标上方窗口，内缩 12px，忽略分层、透明、无重定向位图、隐藏/最小化、显式区域、cloaked 窗口。几何估算不是逐像素保证。默认 DirectComposition 的部分 Electron 窗口会漏冻；不得简单删除过滤条件。区域数与差集碎片数均有上限，超预算保守退让。
- 托管脚本同步数字句柄语义不同于聊天 SurfaceTaskOwner 的 Promise 撤销语义，暂不强行改主程序。RAF 时间扣除冻结间隔；计时器按实际到期时间恢复一次，不补跑。部分可见 <35% 仅降托管 RAF，完全遮挡 400ms 后复核冻结。保留画布尾帧，不停音频和共享 ticker，不卸载 WebGL。永久释放需 dispose；未实现可序列化深度休眠。第三方全局脚本、任意 Promise、Worker、库自建循环不保证接管。静态判定是节点启发式，非按实时资源成本自适应。

## 验证
`node --test tests/desktop-* tests/music-desktop-lyrics.test.js tests/preload-registry.test.js tests/owned-preload-subscription.test.mjs`（Bash）54 项通过。`npm run test:desktop-visibility` 仅在独立测试进程关闭 GPU 与 DirectComposition，使用实际 desktop preload 与挂件脚本。默认 GPU 的保守跳过检查：`node_modules/electron/dist/electron.exe tests/fixtures/desktop-visibility-smoke.cjs --direct-test`（依赖本机窗口风格）。

125% DPI 两个计数型挂件，5.2 秒对照：可见 312/312 帧，左侧全遮挡 0/312 帧；部分遮挡 0.9 秒 13/55 帧。开关、揭开、100 次程序化移动后重新冻结、进程被杀后唤醒通过。一次扫描 114–4049 微秒（墙钟时间，非进程总 CPU）。渲染进程单段 CPU 0.156%→0.136%，工作集 139176→141236 KiB，不推断整机净节能或内存收益。尚需真实鼠标拖动、混合 DPI、高刷、多窗、长期驻留、重型 GPU 与打包验收。先比较关/开净成本，再决定是否扩大覆盖。
