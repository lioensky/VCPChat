# -*- coding: utf-8 -*-
"""Windows UI Automation 探测、短期元素引用与语义动作。"""

import hashlib
import json
import os
import re
import time
import uuid

from . import native, uia_tree
from .diff import changed_regions, crops, is_blank
from .errors import ScreenPilotError

_INTERACTIVE_TYPES = {
    "ButtonControl", "EditControl", "MenuItemControl", "CheckBoxControl",
    "RadioButtonControl", "ComboBoxControl", "HyperlinkControl",
    "ListItemControl", "TreeItemControl", "TabItemControl",
    "SliderControl", "SpinnerControl", "ToolBarControl",
    "MenuBarControl", "DataItemControl", "ScrollBarControl",
}

_TYPE_ALIASES = {
    "button": "ButtonControl",
    "edit": "EditControl",
    "menuitem": "MenuItemControl",
    "checkbox": "CheckBoxControl",
    "radiobutton": "RadioButtonControl",
    "combobox": "ComboBoxControl",
    "hyperlink": "HyperlinkControl",
    "listitem": "ListItemControl",
    "treeitem": "TreeItemControl",
    "tabitem": "TabItemControl",
    "slider": "SliderControl",
    "spinner": "SpinnerControl",
    "toolbar": "ToolBarControl",
    "menubar": "MenuBarControl",
    "dataitem": "DataItemControl",
    "scrollbar": "ScrollBarControl",
}

# 模型思考和人工审批常超过两分钟；引用是否仍指向原控件由指纹核对，不依赖有效期
_ELEMENT_TTL_SECONDS = 600
_ELEMENT_CACHE_LIMIT = 5000
_element_cache = {}
# 每个窗口的控件编号：同一控件在多次检查之间保持同一编号，可直接作为 elementId 使用
_numbers = {}
# 控件过多、读不完的窗口及发现的时间
_oversized = {}

_NUMBER_LIMIT = 20000
# 网页类软件的控件层级常有几十层；整棵树已一次取回，多走几层没有代价
_FULL_DEPTH = 200

# 操作后等待界面更新：有变化时等到连续两次读取一致，没有变化时最多等 500 ms
_SETTLE_IDLE_SECONDS = 0.5
_SETTLE_LIMIT_SECONDS = 1.5
_SNAPSHOT_BUDGET_MS = 800
# 滚动条等部件与任务无关，不列入界面变化
_CHANGE_TYPES = (_INTERACTIVE_TYPES - {"ScrollBarControl", "ToolBarControl", "MenuBarControl"}) | {
    "TextControl", "StatusBarControl", "WindowControl",
}


# 输入法状态提示，由系统创建在软件进程里
_INPUT_INDICATORS = ("UAC_InputIndicatorOverlayWnd", "UAC Input Indicator")


def _safe(getter, default=None):
    try:
        return getter()
    except Exception:
        return default


def _normalize_type(value):
    if not value:
        return None
    normalized = str(value).strip().lower().replace(" ", "")
    if normalized in _TYPE_ALIASES:
        return _TYPE_ALIASES[normalized]
    for candidate in _INTERACTIVE_TYPES:
        if normalized in (candidate.lower(), candidate.lower().replace("control", "")):
            return candidate
    return str(value)


def _runtime_id(control):
    value = _safe(lambda: control.GetRuntimeId(), None)
    if value is None:
        return None
    try:
        return [int(item) for item in value]
    except Exception:
        return list(value) if hasattr(value, "__iter__") else [str(value)]


def _fingerprint(hwnd, info):
    stable = {
        "hwnd": int(hwnd),
        "runtimeId": info.get("runtimeId"),
        "automationId": info.get("automationId"),
        "controlType": info.get("controlType"),
        "name": info.get("name"),
    }
    encoded = json.dumps(stable, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:16]


def _sweep_cache():
    # 字典按写入次序排列，最早的在最前
    now = time.monotonic()
    while _element_cache:
        oldest = next(iter(_element_cache))
        if (len(_element_cache) <= _ELEMENT_CACHE_LIMIT
                and now - _element_cache[oldest]["createdAt"] <= _ELEMENT_TTL_SECONDS):
            return
        del _element_cache[oldest]


def _forget_closed_windows():
    import win32gui

    for table in (_numbers, _oversized):
        for hwnd in [hwnd for hwnd in table if not win32gui.IsWindow(hwnd)]:
            del table[hwnd]
    uia_tree.forget_closed_windows()


def _remember_element(hwnd, control, info):
    """登记控件，返回 (elementId, 编号)。同一控件再次读取时沿用原来的引用，不重复占用缓存。"""
    table = _numbers.get(int(hwnd))
    if table is None:
        _forget_closed_windows()
        # 工作进程重启后换一段编号，重启前的编号不会指向别的控件
        restarts = int(os.environ.get("SCREENPILOT_WORKER_RESTARTS") or 0)
        table = _numbers[int(hwnd)] = {"next": restarts * 1000 + 1, "byKey": {}, "ids": {}}
    elif len(table["byKey"]) > _NUMBER_LIMIT:
        table["byKey"].clear()
        table["ids"].clear()
    key = (info["fingerprint"], info["occurrence"])
    number = table["byKey"].get(key)
    if number is None:
        number = table["byKey"][key] = table["next"]
        table["next"] += 1
    element_id = table["ids"].setdefault(number, f"uia:{int(hwnd)}:{uuid.uuid4().hex}")
    _element_cache.pop(element_id, None)
    _element_cache[element_id] = {
        "createdAt": time.monotonic(),
        "hwnd": int(hwnd),
        "control": control,
        "fingerprint": info["fingerprint"],
        "occurrence": info["occurrence"],
    }
    _sweep_cache()
    return element_id, number


def _element_id_from_reference(hwnd, reference):
    """把检查结果中的编号（17 或 [17]）换成内部引用；已是内部引用时原样返回。"""
    match = re.fullmatch(r"\[?(\d+)\]?", str(reference).strip())
    if not match:
        return str(reference)
    return _numbers.get(int(hwnd), {}).get("ids", {}).get(int(match.group(1)))


def element_info(hwnd, control, depth=0, parent_id=None, occurrences=None, occurrence=1):
    """occurrences 统计没有 runtimeId 的同名同类控件，按出现次序区分它们。"""
    rect = _safe(lambda: control.BoundingRectangle, None)
    if rect is None:
        return None

    width = int(_safe(lambda: rect.width(), 0) or 0)
    height = int(_safe(lambda: rect.height(), 0) or 0)
    if width <= 0 or height <= 0:
        return None

    left = int(_safe(lambda: rect.left, 0) or 0)
    top = int(_safe(lambda: rect.top, 0) or 0)
    control_type_name = str(_safe(lambda: control.ControlTypeName, "") or "")
    info = {
        "name": str(_safe(lambda: control.Name, "") or ""),
        "automationId": str(_safe(lambda: control.AutomationId, "") or ""),
        "className": str(_safe(lambda: control.ClassName, "") or ""),
        "frameworkId": str(_safe(lambda: control.FrameworkId, "") or ""),
        "controlType": control_type_name.replace("Control", ""),
        "controlTypeName": control_type_name,
        "processId": _safe(lambda: int(control.ProcessId), None),
        "nativeWindowHandle": _safe(lambda: int(control.NativeWindowHandle), 0) or 0,
        "runtimeId": _runtime_id(control),
        "boundingRect": {
            "x": left,
            "y": top,
            "width": width,
            "height": height,
            "space": "screenPhysical",
        },
        "clickablePoint": {
            "x": left + width // 2,
            "y": top + height // 2,
            "space": "screenPhysical",
        },
        "isEnabled": bool(_safe(lambda: control.IsEnabled, False)),
        "isOffscreen": bool(_safe(lambda: control.IsOffscreen, False)),
        "isKeyboardFocusable": bool(_safe(lambda: control.IsKeyboardFocusable, False)),
        "hasKeyboardFocus": bool(_safe(lambda: control.HasKeyboardFocus, False)),
        "helpText": str(_safe(lambda: control.HelpText, "") or ""),
        "accessKey": str(_safe(lambda: control.AccessKey, "") or ""),
        "acceleratorKey": str(_safe(lambda: control.AcceleratorKey, "") or ""),
        "depth": int(depth),
        "parentElementId": parent_id,
    }
    info["supportedPatterns"] = _safe(control.patterns, [])
    if "value" in info["supportedPatterns"]:
        info["value"] = str(_safe(control.value, "") or "")[:1000]
    if "toggle" in info["supportedPatterns"]:
        info["checked"] = _safe(control.toggled, None)
    if "selectionItem" in info["supportedPatterns"]:
        info["selected"] = _safe(control.selected, None)

    info["fingerprint"] = _fingerprint(hwnd, info)
    if occurrences is not None and not info.get("runtimeId"):
        occurrence = occurrences[info["fingerprint"]] = occurrences.get(info["fingerprint"], 0) + 1
    info["occurrence"] = occurrence
    info["elementId"], info["number"] = _remember_element(hwnd, control, info)
    return info


def _could_match(control, selector):
    """读取全部属性之前先比对名称和标识；读不到时按可能匹配处理。"""
    for key, attribute in (("name", "Name"), ("automationId", "AutomationId")):
        if selector.get(key) is None:
            continue
        try:
            actual = getattr(control, attribute)
        except Exception:
            continue
        if not _matches({key: actual}, {key: selector[key], "matchMode": selector.get("matchMode")}):
            return False
    return True


def inspect(hwnd, *, max_depth=5, max_items=50, control_type=None,
            include_noninteractive=False, time_budget_ms=3000, selector=None, root=None):
    """
    遍历窗口 UIA 树并返回结构化元素及截断诊断。

    selector 用于跳过明确不匹配的控件；root 为已经取回的控件树，不提供时重新读取。
    """
    if root is None:
        _safe(lambda: uia_tree.awaken(hwnd))
    started = time.monotonic()
    if root is None:
        root = uia_tree.read_tree(hwnd)
    if root is None:
        raise ScreenPilotError(
            "UIA_WINDOW_UNAVAILABLE",
            f"无法从 HWND:{hwnd} 获取 UI Automation 根元素。",
            retryable=True,
        )

    target_type = _normalize_type(control_type)
    max_depth = max(0, min(int(max_depth), _FULL_DEPTH))
    max_items = max(1, min(int(max_items), 5000))
    time_budget_ms = max(100, min(int(time_budget_ms), 30000))
    elements = []
    visited = 0
    truncated_reason = None
    reached_max_depth = False
    seen_runtime_ids = set()
    occurrences = {}

    def walk(control, depth, parent_id=None):
        nonlocal visited, truncated_reason, reached_max_depth
        if truncated_reason or depth > max_depth:
            return
        if (time.monotonic() - started) * 1000 >= time_budget_ms:
            truncated_reason = "timeout"
            return
        if len(elements) >= max_items:
            truncated_reason = "maxItems"
            return

        visited += 1
        runtime_id = _runtime_id(control)
        runtime_key = tuple(runtime_id) if runtime_id else None
        if runtime_key and runtime_key in seen_runtime_ids:
            return
        if runtime_key:
            seen_runtime_ids.add(runtime_key)

        type_name = str(_safe(lambda: control.ControlTypeName, "") or "")
        is_interactive = type_name in _INTERACTIVE_TYPES
        current_parent_id = parent_id

        if (is_interactive or include_noninteractive) and (
            not target_type or type_name.lower() == target_type.lower()
        ) and (not selector or _could_match(control, selector)):
            info = element_info(hwnd, control, depth, parent_id, occurrences)
            if info:
                elements.append(info)
                current_parent_id = info["elementId"]

        children = _safe(lambda: control.GetChildren())
        if children is None:
            # 读取失败不等于没有子控件
            truncated_reason = "readFailed"
            return
        if depth >= max_depth:
            reached_max_depth = reached_max_depth or bool(children)
            return

        for child in children:
            walk(child, depth + 1, current_parent_id)
            if truncated_reason:
                break

    walk(root, 0)
    elapsed_ms = round((time.monotonic() - started) * 1000, 2)
    return {
        "windowTitle": str(_safe(lambda: root.Name, "") or f"HWND:{hwnd}"),
        "elementCount": len(elements),
        "elements": elements,
        "visitedNodes": visited,
        "elapsedMs": elapsed_ms,
        "truncated": truncated_reason is not None,
        "truncatedReason": truncated_reason,
        "reachedMaxDepth": reached_max_depth,
        "maxDepth": max_depth,
        "maxItems": max_items,
    }


def _matches(info, selector):
    if selector.get("name") is not None:
        expected = str(selector["name"]).casefold()
        actual = str(info.get("name") or "").casefold()
        mode = str(selector.get("matchMode") or "exact").lower()
        if mode == "contains":
            if expected not in actual:
                return False
        elif actual != expected:
            return False

    if selector.get("automationId") is not None:
        if str(info.get("automationId") or "") != str(selector["automationId"]):
            return False

    expected_type = _normalize_type(selector.get("controlType"))
    if expected_type and str(info.get("controlTypeName") or "").lower() != expected_type.lower():
        return False

    return True


def resolve_element(hwnd, selector, *, max_depth=12, time_budget_ms=5000):
    """按 elementId 或稳定选择器解析 UIA 控件。"""
    selector = dict(selector or {})
    reference = selector.get("elementId")

    if reference:
        # 引用失效时不按名称另找：列表重建后，同名控件可能已经是另一项
        _sweep_cache()
        element_id = _element_id_from_reference(hwnd, reference)
        cached = _element_cache.get(element_id)
        info = None
        if cached and cached["hwnd"] == int(hwnd):
            info = _safe(lambda: element_info(
                hwnd, cached["control"].refresh(), occurrence=cached["occurrence"]))
            if not info or info["fingerprint"] != cached["fingerprint"]:
                _element_cache.pop(element_id, None)
                info = None
        if info is None:
            raise ScreenPilotError(
                "ELEMENT_STALE",
                f"控件引用 {reference} 无效，或该控件已经改变。请用 InspectUI 重新查看。",
                retryable=True,
            )
        if not _matches(info, selector):
            raise ScreenPilotError(
                "ELEMENT_MISMATCH",
                f"控件引用 {reference} 是 {info['controlType']} “{info['name']}”，"
                "与同时给出的名称、标识或类型不一致。",
            )
        return cached["control"].live(), info

    # 没有任何条件时会匹配到窗口里的第一个控件
    if not any(selector.get(key) for key in ("name", "automationId", "controlType")):
        raise ScreenPilotError(
            "INVALID_SELECTOR", "必须提供 elementId、name、automationId 或 controlType。")

    _safe(lambda: uia_tree.awaken(hwnd))
    root = uia_tree.read_tree(hwnd)

    def search(depth):
        found = inspect(
            hwnd, max_depth=depth, max_items=5000, include_noninteractive=True,
            time_budget_ms=time_budget_ms, selector=selector, root=root,
        )
        return found, [item for item in found["elements"] if _matches(item, selector)]

    result, matches = search(max_depth)
    index = max(1, int(selector.get("index") or 1))
    if len(matches) < index and result["reachedMaxDepth"] and not result["truncated"]:
        # 网页类软件的控件层级常超过 12 层
        result, matches = search(_FULL_DEPTH)

    if len(matches) < index and (result["truncated"] or result["reachedMaxDepth"]):
        raise ScreenPilotError(
            "SCAN_INCOMPLETE", "窗口控件没有读完，无法确定目标是否存在。",
            retryable=True, details={"reason": result["truncatedReason"] or "maxDepth"})
    if not matches:
        raise ScreenPilotError(
            "ELEMENT_NOT_FOUND",
            "未找到符合 UI Automation 选择器的元素。",
            retryable=True,
            details={"selector": selector, "visitedNodes": result["visitedNodes"]},
        )
    if index > len(matches):
        raise ScreenPilotError(
            "ELEMENT_INDEX_OUT_OF_RANGE",
            f"找到 {len(matches)} 个元素，但请求第 {index} 个。",
            details={"selector": selector, "matchCount": len(matches)},
        )

    selected = matches[index - 1]
    cached = _element_cache.get(selected["elementId"])
    if not cached:
        raise ScreenPilotError("ELEMENT_STALE", "UIA 元素引用已经失效。", retryable=True)
    return cached["control"].live(), selected


def describe_state(info):
    """控件状态的简短文字，用于检查结果和界面变化。"""
    return (
        (f" 值=\"{info['value']}\"" if info.get("value") else "")
        + (" [已勾选]" if info.get("checked") else "")
        + (" [已选中]" if info.get("selected") else "")
        + (" [屏幕外]" if info.get("isOffscreen") else "")
        + (" [已禁用]" if not info.get("isEnabled", True) else "")
    )


def _describe(info):
    return f"[{info['number']}] {info['controlType']} \"{info['name']}\"{describe_state(info)}"


def snapshot(hwnd, root=None):
    """读取窗口内的控件；窗口过大、未能在时限内读完时返回 None，并在一分钟内不再尝试。"""
    if time.monotonic() - _oversized.get(int(hwnd), float("-inf")) < 60:
        return None
    result = _safe(lambda: inspect(
        hwnd, max_depth=_FULL_DEPTH, max_items=5000, include_noninteractive=True,
        time_budget_ms=_SNAPSHOT_BUDGET_MS, root=root,
    ))
    if not result or result["truncated"]:
        if result:
            _oversized[int(hwnd)] = time.monotonic()
        return None
    found = {}
    for info in result["elements"]:
        interactive = info["controlTypeName"] in _INTERACTIVE_TYPES
        if info["controlTypeName"] not in _CHANGE_TYPES or not (info["name"] or interactive):
            continue
        if info["isOffscreen"] and not interactive:
            continue
        # 控件改名后编号会变，有 runtimeId 时仍能认出是同一个控件
        key = tuple(info["runtimeId"]) if info.get("runtimeId") else info["number"]
        found[key] = info
    return found


def _texts(snapshot):
    return {key: f"{info['name']}{describe_state(info)}" for key, info in snapshot.items()}


def _process_windows(hwnd):
    import win32process
    from .windows import enumerate_windows

    pid = win32process.GetWindowThreadProcessId(int(hwnd))[1]
    return {
        int(item["hwnd"]): item["title"] for item in enumerate_windows(pid=pid, min_size=1)
        if item["className"] not in _INPUT_INDICATORS
    }


def observe_before(hwnd, capture=None):
    """capture 返回窗口画面，用于发现画布等自绘内容的变化；不提供时只比较控件。"""
    image = _safe(capture) if capture else None
    if image is not None and is_blank(image):
        image = None
    return {
        "windows": _safe(lambda: _process_windows(hwnd), {}),
        "elements": snapshot(hwnd),
        "capture": capture,
        "image": image,
    }


def _wait_until_settled(read, same, initial):
    """
    反复读取界面：有变化时等到连续两次一致，没有变化时最多等 _SETTLE_IDLE_SECONDS。
    返回 (最后一次读取, 途中各次读取)。
    """
    started = time.monotonic()
    readings = []
    while True:
        time.sleep(0.1)
        current = read()
        elapsed = time.monotonic() - started
        if current is None or elapsed >= _SETTLE_LIMIT_SECONDS:
            return current, readings
        if readings and same(readings[-1], current) and (
            elapsed >= _SETTLE_IDLE_SECONDS or not same(initial, current)
        ):
            return current, readings
        readings.append(current)


def describe_changes(hwnd, before, *, with_images=False, max_added=40, max_changed=20):
    """
    等待界面更新完毕，说明相对 before 的变化。

    返回 {"text": 说明, "images": [(屏幕 x, 屏幕 y, 图片)], "elements": 现在的控件,
    "windows": 新打开的窗口, "unlisted": 有变化但没有列出的控件}。
    """
    import win32gui

    old, old_image = before["elements"], before["image"]
    capture = (lambda: _safe(before["capture"])) if old_image is not None else None
    new = image = None
    passing = []
    if old is not None:
        new, passing = _wait_until_settled(
            lambda: snapshot(hwnd), lambda a, b: _texts(a) == _texts(b), old)
    if new is None and capture:
        image, _ = _wait_until_settled(
            capture, lambda a, b: changed_regions(a, b) == [], old_image)

    lines = []
    unlisted = set()
    windows = _safe(lambda: _process_windows(hwnd), {})
    opened = [handle for handle in windows if handle not in before["windows"]]
    for handle in opened:
        lines.append(f"新窗口: \"{windows[handle]}\" hwnd={handle}")
    closed = bool(before["windows"]) and int(hwnd) not in windows
    if closed:
        lines.append("当前窗口已关闭")
    elif new is not None:
        old_text, new_text = _texts(old), _texts(new)
        changed = [key for key in new if key in old and new_text[key] != old_text[key]]
        added = [key for key in new if key not in old]
        removed = [key for key in old if key not in new]
        for key in changed[:max_changed]:
            lines.append(f"变化: {_describe(new[key])}（原为 \"{old_text[key]}\"）")
        for key in added[:max_added]:
            lines.append(f"新增: {_describe(new[key])}")
        brief = {
            key: info for reading in passing for key, info in reading.items()
            if key not in old and key not in new and info["name"]
        }
        for info in list(brief.values())[:5]:
            lines.append(f"曾短暂出现: {_describe(info)}")
        unlisted = {*changed[max_changed:], *added[max_added:]}
        if unlisted:
            lines.append(f"另有 {len(unlisted)} 项变化未列出，请用 InspectUI 查看")
        if removed:
            numbers = ", ".join(f"[{old[key]['number']}]" for key in removed[:10])
            lines.append(f"消失: {numbers}{' 等' if len(removed) > 10 else ''}，共 {len(removed)} 项")

    images = []
    if not closed and capture and (with_images or new is None or not lines):
        if image is None:
            image = capture()
        regions = changed_regions(old_image, image)
        left, top = win32gui.GetWindowRect(int(hwnd))[:2]
        if regions and with_images:
            images = [(left + x, top + y, part) for x, y, part in crops(image, regions)]
        elif regions:
            places = "、".join(f"({left + l},{top + t} {r - l}×{b - t})" for l, t, r, b in regions)
            lines.append(
                ("控件没有变化，但" if new is not None else "")
                + f"画面区域 {places} 变了，可用 ScreenCapture 查看")
    if not closed and not new and not images and not lines:
        # 没有控件可比（未读全，或软件不提供）时，不能只凭控件说没有变化
        if image is None:
            lines.append("未能比较操作前后的界面，请用 ScreenCapture 查看")
        elif new is None:
            lines.append("没有读全控件，画面没有变化")

    if lines:
        text = "界面变化:\n" + "\n".join(f"  {line}" for line in lines)
    else:
        text = "界面变化: 见附图" if images else "界面变化: 没有观察到变化"
    return {"text": text, "images": images, "elements": new, "windows": opened, "unlisted": unlisted}


def perform_action(hwnd, selector, action, value=None, *, report=None):
    """
    优先使用 UIA Pattern 执行语义动作；标准按钮和输入框走控件消息，不激活窗口。

    report 提供 before() 和 after(before)，分别在动作前后调用，用于返回界面变化。
    """
    control, info = resolve_element(hwnd, selector)
    normalized = str(action or "invoke").strip().lower()

    if not info.get("isEnabled", True):
        raise ScreenPilotError(
            "ELEMENT_DISABLED",
            f"元素“{info.get('name') or info.get('automationId')}”当前已禁用。",
            retryable=True,
        )

    before = report.before() if report else None
    used = native.perform(hwnd, info.get("nativeWindowHandle"), normalized, value)
    if not used:
        # 有变化反馈时由它等待界面更新，不再叠加 uiautomation 默认的 0.5 秒
        used = _perform_pattern(control, info, normalized, value, {"waitTime": 0} if before else {})

    outcome = {
        "action": normalized,
        "actionBackend": "uia",
        "pattern": used,
        "element": info,
    }
    if before:
        outcome["changes"] = report.after(before)
    return outcome


def _expanded(pattern, limit=0.4):
    deadline = time.monotonic() + limit
    while True:
        # 0 为收起；读不到状态时不再重试
        if _safe(lambda: int(pattern.ExpandCollapseState)) != 0:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def _perform_pattern(control, info, normalized, value, wait):
    if normalized in ("invoke", "click"):
        pattern = _safe(lambda: control.GetInvokePattern(), None)
        if pattern:
            pattern.Invoke(**wait)
            used = "InvokePattern"
        else:
            legacy = _safe(lambda: control.GetLegacyIAccessiblePattern(), None)
            if legacy:
                legacy.DoDefaultAction(**wait)
                used = "LegacyIAccessiblePattern"
            else:
                raise ScreenPilotError(
                    "ACTION_UNSUPPORTED",
                    "目标元素不支持 Invoke 或 LegacyIAccessible 默认动作。",
                    details={"supportedPatterns": info.get("supportedPatterns", [])},
                )
    elif normalized in ("setvalue", "set", "type"):
        pattern = _safe(lambda: control.GetValuePattern(), None)
        if not pattern:
            raise ScreenPilotError("ACTION_UNSUPPORTED", "目标元素不支持 ValuePattern。")
        pattern.SetValue(str(value if value is not None else ""), **wait)
        used = "ValuePattern"
    elif normalized == "toggle":
        pattern = _safe(lambda: control.GetTogglePattern(), None)
        if not pattern:
            raise ScreenPilotError("ACTION_UNSUPPORTED", "目标元素不支持 TogglePattern。")
        pattern.Toggle(**wait)
        used = "TogglePattern"
    elif normalized in ("select", "selection"):
        pattern = _safe(lambda: control.GetSelectionItemPattern(), None)
        if not pattern:
            raise ScreenPilotError("ACTION_UNSUPPORTED", "目标元素不支持 SelectionItemPattern。")
        pattern.Select(**wait)
        used = "SelectionItemPattern"
    elif normalized in ("expand", "collapse"):
        pattern = _safe(lambda: control.GetExpandCollapsePattern(), None)
        if not pattern:
            raise ScreenPilotError("ACTION_UNSUPPORTED", "目标元素不支持 ExpandCollapsePattern。")
        used = "ExpandCollapsePattern"
        if normalized == "collapse":
            pattern.Collapse(**wait)
        else:
            pattern.Expand(**wait)
            if not _expanded(pattern):
                # 网页的下拉框只在窗口处于前台时才会展开
                with uia_tree.focus_allowed():
                    pattern.Expand(**wait)
                used += "（窗口不在前台时没有展开，已激活窗口）"
    elif normalized == "focus":
        control.SetFocus()
        used = "SetFocus"
    else:
        raise ScreenPilotError("INVALID_ACTION", f"不支持的 UIA 动作：{normalized}")

    return used


def clear_element_cache():
    _element_cache.clear()
    _numbers.clear()
    _oversized.clear()
