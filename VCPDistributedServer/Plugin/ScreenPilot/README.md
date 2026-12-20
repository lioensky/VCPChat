# ScreenPilot 2.x

ScreenPilot 是运行在每个 VCP 分布式 Windows 设备上的 Computer Use 插件。

## 兼容性承诺

以下旧命令、参数别名和成功返回主体继续兼容：

- `ScreenCapture`
- `ClickAt`
- `ClickText`
- `ClickVisual`
- `InspectUI`
- `ScrollAt`
- `TypeText`
- `QueryWindows`

尤其是 `ScreenCapture` 继续返回：

- `content`
- `resolution`
- `windowRect`
- `savedPath`
- `ocrResults`
- `captureMethod`
- `processName`

2.x 只追加 `captureRect`、`captureBackend` 等字段，不删除或重命名旧字段。

原来的单次 Python stdio 入口仍然可直接运行：

```text
echo {"command":"ScreenCapture"} | python screen_pilot.py
```

插件清单默认使用 `hybridservice/direct`，由 Node.js 常驻协调器管理 Python Worker。

## 运行架构

```text
VCP PluginManager
    │ direct processToolCall
    ▼
ScreenPilotService.js
    │ JSONL over stdio
    ▼
screen_pilot.py --worker
    ├── screenpilot_core/windows.py
    ├── screenpilot_core/geometry.py
    ├── screenpilot_core/ocr.py
    ├── screenpilot_core/uia.py
    ├── screenpilot_core/image_edit.py
    ├── screenpilot_core/interaction.py
    └── screenpilot_core/errors.py
```

### Node.js 常驻协调器负责

- Worker 生命周期。
- 工具请求串行化。
- 请求 ID 与响应关联。
- 超时后终止并重建 Worker。
- 单条只读命令失败后的安全重试；批次不自动重发。
- 服务关闭时清理 Worker。
- 保持 direct 插件返回主体与旧同步插件解包后的 `result` 一致。

动作命令不会自动重放，避免双击、重复输入或重复提交。

### Python Worker 负责

- Win32 窗口枚举与输入。
- GDI、DXGI Desktop Duplication 与虚拟桌面裁剪截图。
- RapidOCR 常驻引擎。
- Windows UI Automation。
- UIA 元素短期引用。
- 图生图局部编辑定位。
- 坐标空间换算。
- `Interact`、等待和验证流程。

## 感知与动作通道

`Interact` 默认按以下顺序降级：

1. `uia`
2. `ocr`
3. `image_edit`

### UIA

适用于标准 Win32、WinForms、WPF、UWP/WinUI 和正确暴露无障碍树的应用。

支持原生 Pattern：

- InvokePattern
- ValuePattern
- TogglePattern
- SelectionItemPattern
- ExpandCollapsePattern
- LegacyIAccessiblePattern
- SetFocus

### OCR

使用常驻 RapidOCR 引擎识别文本和中心坐标。常驻 Worker 避免每次请求重复初始化 OCR 模型。

### image_edit

这是图生图模型的局部编辑定位，不是普通视觉模型坐标输出。

流程保持为：

1. 截取原始界面。
2. 要求图生图模型只在目标中心绘制白色标记。
3. 对原图和编辑图进行像素差分。
4. 使用白色像素密度峰值计算目标中心。
5. 将图像坐标换算为物理屏幕坐标。

该通道适用于游戏、自绘 UI、无文字图标等 UIA/OCR 无法识别的目标。

## 坐标空间

新增数据会显式携带 `space`：

- `screenPhysical`：Windows 虚拟桌面物理像素坐标。
- `imagePixel`：截图图像内部像素坐标。

`windowRect` 表示原始窗口矩形；`captureRect` 表示返回图像实际对应的屏幕区域。

窗口部分移出屏幕时，两者可能不同。OCR 和图生图定位必须以 `captureRect` 为坐标原点。

插件支持位于主屏左侧或上方的副屏，因此合法物理屏幕坐标可以为负数。

## 新命令

### UIAction

直接通过 UIA Pattern 操作控件：

```json
{
  "command": "UIAction",
  "windowTitle": "记事本",
  "automationId": "SaveButton",
  "controlType": "Button",
  "action": "invoke"
}
```

也可以把 `InspectUI` 或界面变化中列出的编号（如 `17`）作为 `elementId`。同一控件的编号在多次检查之间保持不变；控件已经改变时会报错，不会改为操作其他控件。

标准 Win32 按钮和输入框直接接收控件消息，其他控件使用 UI Automation Pattern，都不激活所在窗口。例外是网页的下拉框：窗口不在前台时无法展开，此时会激活窗口再展开，并在结果中说明。

### 界面变化

`UIAction`、使用 uia 通道的 `Interact`，以及 `ClickAt`、`ClickText`、`ClickVisual`、`TypeText`、`ScrollAt` 会在操作后等待界面更新，并返回：

```text
界面变化:
  变化: [44] Button "搜索(R)"（原为 "搜索(R) [已禁用]"）
  新增: [51] Text "搜索结果"
  消失: [16], [18]，共 2 项
  新窗口: "另存为" hwnd=263412
```

- 有变化时等到连续两次读取一致，最多 1.5 秒；没有变化时等 0.5 秒。
- 窗口没有响应时不等待，操作照常发出，并说明未能查看变化。
- 控件没有变化，或控件太多未能在 0.8 秒内读完时，改为比较操作前后的窗口画面，返回变化区域的屏幕坐标。
- 等待期间出现过又消失的控件列为“曾短暂出现”。只画在画面上、没有对应控件的短暂提示可能漏掉。
- 最近一次用 `ScreenCapture` 查看该窗口时，附上变化区域的原尺寸截图及其屏幕坐标，最多 4 处；变化超过窗口的 60% 时附整个窗口。
- 全屏查找的 `ClickText`、`ClickVisual` 在点击前不知道目标窗口，不返回变化。
- 结果只说明界面发生了什么，不等于业务操作成功。传 `reportChanges=false` 可关闭。

### 过期坐标

`ScreenCapture`、`InspectUI` 之后，窗口可能移动，同一位置也可能换成别的控件。`ClickAt` 会先与最近一次查看时的界面核对，不一致时不点击，返回 `COORDINATE_STALE`：

- 窗口移动过：给出换算后的坐标。使用 `relativeToWindow` 时不受移动影响。
- 窗口改变了大小，或全屏截图中的该位置现在是另一个窗口：需要重新查看。
- 坐标处最小的可操作控件换了名称或类型：说明原来和现在各是什么。确认后重新发送同一坐标即可执行；其他位置的变化仍会分别核对。

最近看的是全屏截图时，只核对该位置的窗口，不核对窗口里的控件。没有查看过的窗口不核对。画布等没有控件的内容只核对窗口位置，画面持续变化不会导致拒绝。

### Interact

统一定位、动作和验证：

```json
{
  "command": "Interact",
  "windowTitle": "安装程序",
  "name": "下一步",
  "controlType": "Button",
  "text": "下一步",
  "description": "安装程序底部的下一步按钮",
  "action": "click",
  "channels": "uia,ocr,image_edit",
  "verifyText": "安装位置",
  "verifyTimeoutMs": 8000
}
```

### WaitForElement

等待 UIA 元素出现或消失：

```json
{
  "command": "WaitForElement",
  "processName": "notepad.exe",
  "name": "保存",
  "controlType": "Button",
  "condition": "appear",
  "timeoutMs": 10000
}
```

### WaitForText

周期截图并等待 OCR 文本：

```json
{
  "command": "WaitForText",
  "text": "保存成功",
  "condition": "appear",
  "timeoutMs": 8000
}
```

## 依赖

安装插件依赖：

```text
python -m pip install -r requirements.txt
```

其中 `dxcam` 提供真正的 DXGI Desktop Duplication。主显示器内的硬件加速窗口 fallback 会优先使用该后端；跨显示器、负坐标区域或 DXGI 初始化失败时自动回退 Pillow `ImageGrab(all_screens=True)`，并通过 `captureBackend` 报告真实后端。

## 测试

纯函数与无桌面副作用测试：

```text
python -m unittest discover -s tests -p "test_*.py" -v
```

静态检查：

```text
python -m py_compile screen_pilot.py screenpilot_core\*.py
node --check ScreenPilotService.js
```

真实桌面集成测试应额外覆盖：

- 主屏和负坐标副屏。
- 不同 DPI。
- 窗口部分移出屏幕。
- Win32、WPF、Electron、自绘 UI。
- UIA Provider 卡顿。
- GDI 黑屏 fallback。
- 图生图标记差分。
- UIA 动作后的状态验证。

## 串行批量调用

用 `command1`、`command2` 等依次写出各步，参数带相同编号：

```text
hwnd: 12345
command1: ClickText, text1: 搜索
command2: TypeText, text2: 你好
command3: ScreenCapture, ocr3: true
```

- 某一步没有指定窗口时，使用不带编号的 `hwnd`、`windowTitle`、`processName` 等窗口参数。其他参数必须带编号。
- 上一步已等到界面稳定，或只是查看时，立即执行下一步；否则间隔 1 秒。各步返回的文字和截图按顺序放在顶层 `content`。
- 某一步失败时停止，`skipped` 列出未执行的编号。`continueOnError=true` 时继续执行后续步骤。
- `command` 与编号指令不能混用，混用时整批不执行。
- 批次超时或 Worker 中断时可能已有部分步骤生效，服务不会重发，应先查看当前界面。

## NavigateIntent（Windows 实验性）

仅 VChat 主进程内分布式服务。每轮将编号截图、OCR 候选、目标和近四步发给支持 JPEG 的 JEV Decision 网关，勿用于敏感窗口。默认前台物理点击；background=true 全程用窗口 PrintWindow 与子窗口 PostMessage，可失焦和遮挡，不支持最小化，不回退桌面截图或物理点击。应用可能忽略消息。危险操作由模型判断，不是权限隔离。

```json
{"command":"NavigateIntent","hwnd":12345,"objective":"打开设置","acceptance":"设置面板可见","maxResolution":"720p","maxSteps":12,"waitMs":2000,"timeoutMs":35000,"execute":false}
```

显式 execute=true 才执行。720p/1080p 是最大 1280×720 / 1920×1080 包围盒，不放大。最后一步只验收；追加等待 1 秒消耗一步。posted 只说明尝试投递，未变化不重按，变化过大时拒绝旧点击。仅 completed=true 表示模型验收通过。超时是操作截止，底层启动和清理可能稍晚返回。

图标可选；缺失退化到 OCR。模型放在 `%LOCALAPPDATA%/VCP/ScreenPilot/icon_detect/model.onnx`。从 microsoft/OmniParser-v2.0 提交 f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4 获取 icon_detect/model.pt，校验 SHA256 dab3d4351ad00b035db829909a4db98354d5a90f6990e4ac00222a9a95d4bf57，独立环境 ultralytics 8.4.250 执行 `YOLO('model.pt').export(format='onnx', imgsz=1280, opset=17, simplify=False, device='cpu')`。权重不随源码分发，遵循上游 icon_detect/LICENSE。运行时用 cv2 与已有 ONNX Runtime，按可用性请求 CUDA、DirectML、CPU；provider 字段为会话首选，不表示所有算子均运行在 GPU。

### Windows GPU（RapidOCR 1.2.3）
Worker 启动前设置 SCREENPILOT_EP=auto（默认）/cpu/dml/cuda。auto 优先加载独立 DirectML 包；在实际加载的 ORT 内按 CUDA → DML → CPU 选可用项，不跨包叠加。初始化或推理失败按模型单向降级，重启 Worker 重试。cpu 忽略独立包。勿同时安装多个 ORT 到同一目录。

PowerShell（使用 Worker 的 Python，需已有基础 ORT 依赖）：
```powershell
$abi = python -c 'import sys;print("%d%d" % sys.version_info[:2])'
python -m pip install --no-deps --target "$env:LOCALAPPDATA\VCP\ScreenPilot\dml$abi" onnxruntime-directml==1.24.4
```