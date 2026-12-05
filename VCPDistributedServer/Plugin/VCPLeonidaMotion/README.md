# VCPLeonidaMotion · 雷奥奈达 × Bluma 全域动效引擎

> **插件类型**：`renderer`（前端渲染层注入插件）
> **配对主题**：`styles/themes/themes雷奥奈达.css`
> **自动门控协议**：实时检测 `:root` 中的 `--vcp-theme-id: "leonida"`。切换到「雷奥奈达 · 晚霞与礁岛」主题时按需挂载交互监听并唤醒动效；切回其他任意主题时立即通过 `AbortController` 卸载全局交互监听并休眠（零样式污染、零轮询定时器、零 RAF 算力消耗）。

## 内置动效模块（可通过窗口右上角 `🌴 Leonida` 胶囊随时开关）

1. **单框透明叠合 + 纯 `Dots` 波峰凝字 & 跨屏发送汇入（Murmur + Chat Composer）**
   - 不移动、不包裹原生 `#messageInput` 节点，采用同级像素镜像对齐 + 中文输入法 `compositionstart/end` 无缝保护。
   - 打字上屏瞬间，输入卡底边波峰剥离桃粉（`#FF8DA1`）与兰托礁岛青（`#38ADA9`）圆点沿二次贝塞尔曲线飞入新字坐标失焦凝结；点击发送或回车时，光粒跨越屏幕汇入新升起的消息气泡。
2. **触点起跑余晖折叠卡（Afterglow Accordion）**
   - 点击工具调用卡（`.vcp-tool-use-bubble`）、工具结果卡（`.vcp-tool-result-bubble`）或思考链卡（`.vcp-thought-chain-bubble`）时，精确从鼠标点击坐标双向发射晚霞→碧海边框余晖。
3. **流式回复 4×4 点阵矩阵（Thinking Loader）**
   - 当 AI 正在流式输出或调用工具等待时，输入卡右上角浮现 4×4 晚霞与礁岛双色点阵呼吸波。
4. **全息微倾日记卡 & 13° 冲刺顶栏（Holo Card + Dash Tabs）**
   - 鼠标掠过女仆日记卡与总结卡时呈现 ±4.5° 视差倾角与双色全息光泽；切换顶栏 Tab 时触发 13° 海岸冲刺惯性与速度线。
5. **0.34× 降采样海岸柔焦波光（Silk / Caustics）**
   - 以超低分辨率渲染海湾晚霞/礁岛阳光柔焦流体，GPU 双线性放大，几乎零显存负担。

---

## 🛠️ 进阶 DIY：如何将底部 `Dots` 圆点模式改为 `ASCII` 字符光海模式？

本插件默认锁定为最清爽的 **纯 `Dots` 圆点光海**。若你偏爱极客感的等宽字符密度海浪（`Murmur` 原生 ASCII 风格），只需 1 步修改：

1. 打开 `VCPDistributedServer/Plugin/VCPLeonidaMotion/plugin.js`；
2. 找到第 **20** 行：
   ```js
   const USE_ASCII_MODE = false;
   ```
   将其改为：
   ```js
   const USE_ASCII_MODE = true;
   ```
3. 保存文件并在 VCPChat 中按 `Ctrl + R` 刷新窗口，底边波浪与飞升凝字粒子即刻变为 `. : ~ + * x o O # @` 等宽字符光海！（也可自由修改第 21 行 `ASCII_RAMP` 数组定制专属字符集。）
