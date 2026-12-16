# -*- coding: utf-8 -*-
"""
一次跨进程调用取回整个窗口的控件及属性。

逐个读取属性时，每个属性都是一次跨进程调用，网页类软件读完一个小页面就要数百毫秒。
"""

import contextlib
import time

_SUBTREE, _ELEMENT = 7, 1  # TreeScope
_DOCUMENT = 50030  # UIA_DocumentControlTypeId

_PROPERTIES = {
    "ProcessId": 30002,
    "Name": 30005,
    "AcceleratorKey": 30006,
    "AccessKey": 30007,
    "HasKeyboardFocus": 30008,
    "IsKeyboardFocusable": 30009,
    "IsEnabled": 30010,
    "AutomationId": 30011,
    "ClassName": 30012,
    "HelpText": 30013,
    "NativeWindowHandle": 30020,
    "IsOffscreen": 30022,
    "FrameworkId": 30024,
}
_VALUE, _IS_SELECTED, _TOGGLE_STATE = 30045, 30079, 30086
_PATTERNS = {
    "invoke": 30031,
    "toggle": 30041,
    "selectionItem": 30036,
    "expandCollapse": 30028,
    "value": 30043,
    "rangeValue": 30033,
    "scroll": 30034,
    "legacyAccessible": 30090,
}


class CachedControl:
    """属性名与 uiautomation.Control 一致，读取的是取回时的值；live 返回可以操作的控件。"""

    def __init__(self, element):
        self.element = element

    def __getattr__(self, name):
        if name not in _PROPERTIES:
            raise AttributeError(name)
        return self.element.GetCachedPropertyValue(_PROPERTIES[name])

    @property
    def ControlTypeName(self):
        from uiautomation import uiautomation as auto
        kind = self.element.CachedControlType
        # CUIAutomation8 把可多行的标准输入框报告为文档，仍按输入框处理
        if kind == _DOCUMENT and str(self.ClassName).lower() == "edit":
            return "EditControl"
        return auto.ControlTypeNames.get(kind, "")

    @property
    def BoundingRectangle(self):
        from uiautomation import uiautomation as auto
        rect = self.element.CachedBoundingRectangle
        return auto.Rect(rect.left, rect.top, rect.right, rect.bottom)

    def GetRuntimeId(self):
        return self.element.GetCachedPropertyValue(30000)

    def GetChildren(self):
        children = self.element.GetCachedChildren()
        return [CachedControl(children.GetElement(i)) for i in range(children.Length)] if children else []

    def patterns(self):
        return [name for name, key in _PATTERNS.items() if self.element.GetCachedPropertyValue(key)]

    def value(self):
        return self.element.GetCachedPropertyValue(_VALUE)

    def toggled(self):
        return self.element.GetCachedPropertyValue(_TOGGLE_STATE) == 1

    def selected(self):
        return bool(self.element.GetCachedPropertyValue(_IS_SELECTED))

    def refresh(self):
        return CachedControl(self.element.BuildUpdatedCache(_cache_request(_ELEMENT)))

    def live(self):
        import uiautomation as auto
        if self.ControlTypeName == "EditControl":
            return auto.EditControl(element=self.element)
        return auto.Control.CreateControlFromElement(self.element)


_automation = None


def _client():
    """系统默认在执行控件动作前把焦点设到目标上，会打断用户并多等约 2 秒；这里关闭它。"""
    global _automation
    if _automation is None:
        import comtypes.client
        from uiautomation import uiautomation as auto

        default = auto._AutomationClient.instance()
        try:
            _automation = comtypes.client.CreateObject(
                "{e22ad333-b25f-460c-83d0-0581107395c9}",  # CUIAutomation8
                interface=default.UIAutomationCore.IUIAutomation2)
            _automation.AutoSetFocus = False
        except Exception:
            _automation = default.IUIAutomation
    return _automation


@contextlib.contextmanager
def focus_allowed():
    """恢复系统默认：执行控件动作前激活窗口并设置焦点。"""
    client = _client()
    if not hasattr(client, "AutoSetFocus"):
        yield
        return
    client.AutoSetFocus = True
    try:
        yield
    finally:
        client.AutoSetFocus = False


def _cache_request(scope):
    client = _client()
    request = client.CreateCacheRequest()
    request.TreeScope = scope
    request.TreeFilter = client.RawViewCondition
    for key in (30000, 30001, 30003, _VALUE, _IS_SELECTED, _TOGGLE_STATE,
                *_PROPERTIES.values(), *_PATTERNS.values()):
        request.AddProperty(key)
    return request


_BROWSER_CLASSES = ("Chrome_WidgetWin_", "MozillaWindowClass")
_awakened = set()


def awaken(hwnd, limit=2.0):
    """
    浏览器内核的窗口（含 Electron 软件）在第一次被读取之后才开始生成网页内容的控件，
    首次读取只有外框。第一次遇到这类窗口时，等到网页内容出现且数量不再增加。
    """
    import win32gui

    hwnd = int(hwnd)
    if hwnd in _awakened:
        return
    _awakened.add(hwnd)
    if not win32gui.GetClassName(hwnd).startswith(_BROWSER_CLASSES):
        return

    def content_size(node, inside=False):
        children = node.GetChildren()
        inside = inside or node.element.CachedControlType == _DOCUMENT
        return (len(children) if inside else 0) + sum(content_size(child, inside) for child in children)

    deadline, previous = time.monotonic() + limit, 0
    while time.monotonic() < deadline:
        root = read_tree(hwnd)
        size = content_size(root) if root else 0
        if size and size == previous:
            return
        previous = size
        time.sleep(0.15)


def forget_closed_windows():
    import win32gui

    _awakened.difference_update([hwnd for hwnd in _awakened if not win32gui.IsWindow(hwnd)])


def read_tree(hwnd):
    element = _client().ElementFromHandleBuildCache(int(hwnd), _cache_request(_SUBTREE))
    return CachedControl(element) if element else None
