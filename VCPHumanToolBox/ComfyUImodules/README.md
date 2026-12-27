# ComfyUI 图像生成 · 前端配置抽屉简明说明

面向人类工具箱 V2 用户的极简指南，在 `ComfyUIGen` 工具详情页按需唤起模板与连接管理抽屉。

## 一、3 步开始
1. **打开抽屉**：在「VCP 人类工具箱」进入 **ComfyUIGen** 工具卡片详情页，点击右上角操作栏的 **「🎨 ComfyUI 模板与连接配置」** 按钮（按需懒加载抽屉）。
2. **测试连接**：在「连接设置」填入 `http://localhost:8188`（或远端 ComfyUI 地址），点击「测试连接」。
3. **保存生效**：在「生成参数 / 提示词配置」完成默认模板、模型与尺寸选择后，点击右下角「保存配置」。

## 二、核心参数说明
- **工作流模板**：选择 `Plugin/ComfyUIGen/workflows/` 下的可用 API 模板（如 `text2img_basic`）。
- **模型与尺寸**：设置 Checkpoint 模型、宽/高；步数（Steps）和 CFG 影响生成质量与耗时。
- **随机种子**：填 `-1` 表示每次随机；固定非 `-1` 整数可精确复现。
- **提示词与 LoRA**：在「提示词配置」填写正向质量增强词与负面词，按需添加 LoRA 并调节权重。

## 三、LoRA 注入规则
1. **多 LoRA 自动组合**：当工作流模板包含 `weilin-comfyui-prompt-all-in-one`（或 `WeiLinComfyUIPromptToLoras`）节点时，配置面板中的 LoRA 列表会自动组合注入。
2. **无该节点时的安全降级**：默认不强行改写节点拓扑，设置里的 LoRA 列表将被安全忽略；也可直接在正向提示词中手写 `<lora:name:strength:clipStrength>` 语法。

## 四、节点免替换保护关键字
在 ComfyUI 节点标题中加入以下任一关键字（不区分大小写），自动参数替换器将跳过该节点：
- **英文**：`no` / `not` / `none` / `skip` / `hold` / `keep`
- **中文**：`别动` / `不替换` / `保持` / `跳过` / `保留`
- 连线引用（如 `["4", 1]`）、未在替换白名单内的自定义节点以及 `SaveImage` 节点默认保持原样。

## 五、导入新工作流模板
在「导入工作流」粘贴或选择从 ComfyUI 导出的 **Save (API Format)** JSON ➔ 点击「验证格式」➔「转换并保存」。

## 六、配置文件位置
- 后端插件配置：`VCPToolBox/Plugin/ComfyUIGen/comfyui-settings.json`
- 后端模板目录：`VCPToolBox/Plugin/ComfyUIGen/workflows/`
