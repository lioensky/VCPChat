# -*- coding: utf-8 -*-
"""标准 Win32 控件的后台操作。

UI Automation 对这类控件执行 Invoke、Toggle、SetValue 时会先激活所在窗口，打断用户输入。
按钮和输入框改为直接接收控件消息，不激活窗口；其他控件返回 None，由 UIA 处理。
"""

import ctypes
from ctypes import wintypes

from .errors import ScreenPilotError

WM_LBUTTONDOWN, WM_LBUTTONUP, WM_CHAR = 0x0201, 0x0202, 0x0102
BM_CLICK = 0x00F5
WM_NULL = 0x0000
CHECK_BOXES = (2, 3, 5, 6)  # BS_CHECKBOX、BS_AUTOCHECKBOX、BS_3STATE、BS_AUTO3STATE
RADIO_BUTTONS = (4, 9)  # BS_RADIOBUTTON、BS_AUTORADIOBUTTON
EM_SETSEL, EM_REPLACESEL = 0x00B1, 0x00C2
GWL_STYLE, ES_READONLY = -16, 0x0800
SMTO_ABORTIFHUNG = 0x0002

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_void_p, ctypes.c_void_p]
_user32.SendMessageTimeoutW.argtypes = [
    wintypes.HWND, wintypes.UINT, ctypes.c_void_p, ctypes.c_void_p,
    wintypes.UINT, wintypes.UINT, ctypes.c_void_p,
]


class _GuiThreadInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD)] + [
        (name, wintypes.HWND)
        for name in ("active", "focus", "capture", "menuOwner", "moveSize", "caret")
    ] + [("caretRect", wintypes.RECT)]


def window_class(hwnd):
    """返回控件的基础类名，WinForms 等派生类也会得到 Button、Edit。"""
    buffer = ctypes.create_unicode_buffer(128)
    _user32.RealGetWindowClassW(hwnd, buffer, 128)
    return buffer.value


def is_responding(hwnd, limit_ms=300):
    """窗口是否还在处理消息。截图和读取控件都要等窗口应答，卡死的窗口会拖住整个调用。"""
    return bool(_user32.SendMessageTimeoutW(
        hwnd, WM_NULL, None, None, SMTO_ABORTIFHUNG, limit_ms, None))


def focused_child(hwnd):
    """返回窗口内当前接收键盘输入的控件；没有则返回 None。"""
    info = _GuiThreadInfo(cbSize=ctypes.sizeof(_GuiThreadInfo))
    thread = _user32.GetWindowThreadProcessId(hwnd, None)
    if not _user32.GetGUIThreadInfo(thread, ctypes.byref(info)) or not info.focus:
        return None
    return info.focus if info.focus == hwnd or _user32.IsChild(hwnd, info.focus) else None


def _send(hwnd, message, wparam, lparam):
    if not _user32.SendMessageTimeoutW(
        hwnd, message, wparam, lparam, SMTO_ABORTIFHUNG, 3000, None
    ):
        raise ScreenPilotError("CONTROL_NOT_RESPONDING", "目标控件没有响应，内容可能没有写入。")


def replace_text(hwnd, text):
    """点入输入框后替换全部内容，应用会收到与用户输入相同的变更通知。"""
    if _user32.GetWindowLongW(hwnd, GWL_STYLE) & ES_READONLY:
        raise ScreenPilotError("ELEMENT_READONLY", "目标输入框是只读的。")
    point = 4 << 16 | 4
    _send(hwnd, WM_LBUTTONDOWN, 1, point)
    _send(hwnd, WM_LBUTTONUP, 0, point)
    _send(hwnd, EM_SETSEL, 0, ctypes.c_void_p(-1))
    buffer = ctypes.create_unicode_buffer(text)
    _send(hwnd, EM_REPLACESEL, 1, ctypes.addressof(buffer))


def _button_style(hwnd):
    return _user32.GetWindowLongW(hwnd, GWL_STYLE) & 0x0F  # BS_TYPEMASK


def perform(top_hwnd, hwnd, action, value=None):
    """操作标准按钮或输入框，返回所用方式；不适用时返回 None。"""
    if not hwnd or hwnd == top_hwnd:
        return None
    kind = window_class(hwnd).lower()
    is_button = kind == "button" and (
        action in ("invoke", "click")
        or action == "toggle" and _button_style(hwnd) in CHECK_BOXES
        or action in ("select", "selection") and _button_style(hwnd) in RADIO_BUTTONS)
    is_edit = (kind == "edit" or kind.startswith("richedit")) and action in ("setvalue", "set", "type")
    if not (is_button or is_edit):
        return None
    if not _user32.IsWindowEnabled(top_hwnd):
        raise ScreenPilotError("WINDOW_DISABLED", "该窗口正被它打开的对话框挡住，请先处理对话框。")
    if is_button:
        # 点击可能打开模态对话框，不能等待消息返回
        # 控件已销毁或权限不足时投递失败，改由 UI Automation 处理
        return "BM_CLICK" if _user32.PostMessageW(hwnd, BM_CLICK, None, None) else None
    replace_text(hwnd, "" if value is None else str(value))
    return "EM_REPLACESEL"
