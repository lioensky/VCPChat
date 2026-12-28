# ComfyUI 图像生成 · 前端配置抽屉简明说明

面向人类工具箱 V2 用户的极简指南，在 `ComfyUIGen` 工具详情页按需唤起模板与连接管理抽屉。

## 一、3 步开始
1. **打开抽屉**：在「VCP 人类工具箱」进入 **ComfyUIGen** 工具卡片详情页，点击表单底部操作栏右侧的 **「⚙️ ComfyUI 模板与连接配置」** 按钮（按需懒加载抽屉，默认激活「连接设置」页签，共含「生成参数 / 连接设置 / 提示词配置 / 工作流管理 / 导入工作流」五页签）。
2. **测试连接**：在「连接设置」填入 `http://localhost:8188`（或远端 ComfyUI 地址与可选 API Key），点击「测试连接」（成功后自动拉取可用 Checkpoint 模型、采样器、调度器与 LoRA 列表）。
3. **保存生效**：在「生成参数 / 提示词配置」完成默认模板、模型与尺寸选择后，点击抽屉底部「保存配置」。

## 二、核心参数说明
- **工作流模板**：选择 `Plugin/ComfyUIGen/workflows/` 下的可用 API 模板（如 `text2img_basic`）。
- **模型与尺寸**：设置 Checkpoint 模型、宽/高（支持一键尺寸预设）；采样步数（Steps）和 CFG Scale 影响生成质量与耗时。
- **随机种子**：填 `-1` 表示每次运行时自动生成随机合法种子；固定非 `-1` 整数可精确复现。
- **提示词与 LoRA**：在「提示词配置」填写质量增强词（`qualityTags`）与默认负面提示词（`negativePrompt`），按需添加 LoRA 并调节模型强度与 CLIP 强度。

## 三、LoRA 注入规则（双轨机制）
1. **配置抽屉 LoRA 列表（提示词标签注入 `{{LORAS}}`）**：`ComfyUIGen.js` 会将抽屉中所有已启用的 LoRA 格式化为 `<lora:name:strength:clipStrength>` 字符串（`{{LORAS}}`），并与用户提示词、`qualityTags` 一并拼接进 `{{POSITIVE_PROMPT}}`。当工作流模板包含 `WeiLinPromptToString` + `WeiLinComfyUIPromptToLoras`（`weilin-comfyui-prompt-all-in-one`）等解析提示词内嵌 LoRA 语法的节点时，可自动加载多个 LoRA 权重；若模板仅使用原生 `CLIPTextEncode`（不解析 `<lora:...>` 语法），请在抽屉中取消勾选/移除 LoRA 项（或让模板改用仅含纯用户输入的 `{{USER_PROMPT}}` / `{{PROMPT_INPUT}}` 占位符），以免标签作为普通文本拼入正向提示词。
2. **单次调用节点式 `LoraLoader` 控制**：单次调用 `ComfyUIGen` 显式传入 `lora_name`（配合可选 `lora_strength` / `lora_clip_strength`）时，后端直接改写工作流中的 `LoraLoader` 节点输入；若显式传入空字符串 `lora_name: ""`，则自动绕过并重连移除工作流中的所有 `LoraLoader` 节点。

## 四、节点免替换保护规则
在 ComfyUI 节点标题（`_meta.title`）中加入以下任一关键字（不区分大小写），模板转换器 `WorkflowTemplateProcessor` 将跳过该节点：
- **英文**：`no` / `not` / `none` / `skip` / `hold` / `keep`
- **中文**：`别动` / `不替换` / `保持` / `跳过` / `保留`（以及 `非修改节点`；标题含 `lora` 的 `WeiLinPromptToString` 节点亦自动保留）
- **结构与类型白名单保护**：仅对 7 类已知节点（`KSampler`、`EmptyLatentImage`、`CheckpointLoaderSimple`、`easy comfyLoader`、`WeiLinPromptToString`、`PrimitiveString`、`CLIPTextEncode`）的目标标量字段做占位符替换；`VAEDecode`、`SaveImage`、`UpscaleModelLoader`、`UltralyticsDetectorProvider`、`SAMLoader`、`FaceDetailer` 等显式保留节点、白名单外的自定义 `class_type` 以及所有连线引用数组（如 `["4", 1]`）一律原样保留。

## 五、导入新工作流模板
在「导入工作流」页签填写 **工作流名称**（仅限英文、数字、下划线与连字符 `/^[A-Za-z0-9_-]{1,80}$/`，如 `portrait_hd`），并在文本框粘贴从 ComfyUI 导出的 **Save (API Format)** JSON ➔ 点击「验证格式」（本地 JSON 语法校验）➔ 点击「转换并保存」（调用后端 `WorkflowTemplateProcessor.convertToTemplate` 注入占位符并落盘至 `workflows/<name>.json`）。

## 六、配置文件位置
- 后端插件配置：`VCPToolBox/Plugin/ComfyUIGen/comfyui-settings.json`
- 后端模板目录：`VCPToolBox/Plugin/ComfyUIGen/workflows/`
