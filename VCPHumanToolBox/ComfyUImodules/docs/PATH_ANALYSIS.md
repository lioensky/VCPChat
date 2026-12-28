# ComfyUIGen 跨环境路径发现机制说明（`PathResolver.js`）

## 设计背景

前端 `VCPChat` 与后端 `VCPToolBox` 可能采用同级并列目录、自定义环境变量指向或打包便携布局。`VCPHumanToolBox/ComfyUImodules/PathResolver.js` 在主进程（由 `modules/ipc/humanToolboxHandlers.js` 调用）中提供带缓存的多策略路径发现，避免硬编码单一相对层级失效。

## 六级寻址优先级

`PathResolver#findVCPToolBoxPath()` 按以下顺序依次探测并校验 `<toolboxPath>/Plugin/ComfyUIGen` 是否存在，首个命中结果即缓存复用：

1. **环境变量显式指定（最高优先级）**：读取 `process.env.VCPTOOLBOX_PATH` 或 `process.env.VCP_TOOLBOX_PATH`。
2. **Electron `app.getAppPath()` 邻接探测**：检查 `path.resolve(app.getAppPath(), '..', 'VCPToolBox')` 与 `path.resolve(app.getAppPath(), 'VCPToolBox')`（覆盖标准双仓并列与打包资源目录）。
3. **模块与工作目录相对回退**：检查 `VCPHumanToolBox/ComfyUImodules` 向上三级目录及 `process.cwd()` 同级/子级 `VCPToolBox`。
4. **平台常见安装目录**：按 `win32` / `darwin` / `linux` 检查标准应用安装与用户数据目录。
5. **向上逐级搜索**：从当前模块目录向上最多回溯 5 层查找 `VCPToolBox`。
6. **用户/临时目录兜底初始化**：若以上路径均未命中，依次尝试在 `~/.vcpchat/VCPToolBox`（或 `<os.tmpdir()>/vcpchat/VCPToolBox`）下自动创建 `Plugin/ComfyUIGen` 目录并返回该 `VCPToolBox` 根路径，确保配置面板仍可读写默认配置。

## 解析产物方法

- `getPluginPath()` ➔ `<VCPToolBox>/Plugin/ComfyUIGen`
- `getConfigFilePath()` ➔ `<VCPToolBox>/Plugin/ComfyUIGen/comfyui-settings.json`
- `getWorkflowsPath()` ➔ `<VCPToolBox>/Plugin/ComfyUIGen/workflows`
- `getWorkflowProcessorPath()` ➔ `<VCPToolBox>/Plugin/ComfyUIGen/WorkflowTemplateProcessor.js`（文件不存在时抛错）
