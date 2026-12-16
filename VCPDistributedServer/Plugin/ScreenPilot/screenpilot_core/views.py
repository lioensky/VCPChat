# -*- coding: utf-8 -*-
"""记录模型最近一次看到的界面，用于拒绝过期坐标，以及决定是否附上变化区域的截图。

坐标来自之前的截图或 InspectUI。点击时窗口可能已经移动，同一位置也可能换成了别的控件，
照旧点下去会操作到错误的目标。这里只在能确定不一致时拒绝；没有记录时照常执行。
"""

import ctypes
import time

from .errors import ScreenPilotError
from .uia import _INTERACTIVE_TYPES

_LIMIT = 30
_views = {}


def _rect(hwnd):
    import win32gui
    return tuple(win32gui.GetWindowRect(int(hwnd)))


def _stacked_windows():
    """从上到下列出桌面上能点到的顶层窗口。"""
    import win32gui

    found = []

    def visit(hwnd, _):
        if win32gui.IsWindowVisible(hwnd) and not win32gui.IsIconic(hwnd):
            cloaked = ctypes.c_int()
            ctypes.windll.dwmapi.DwmGetWindowAttribute(
                hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))  # DWMWA_CLOAKED
            style = win32gui.GetWindowLong(hwnd, -20)  # GWL_EXSTYLE
            if not cloaked.value and not style & 0x20:  # WS_EX_TRANSPARENT，鼠标会穿过去
                found.append({
                    "hwnd": int(hwnd), "rect": _rect(hwnd),
                    "title": win32gui.GetWindowText(hwnd) or f"HWND:{hwnd}",
                })
        return True

    win32gui.EnumWindows(visit, None)
    return found


def remember(hwnd, elements, *, image=False):
    """hwnd 为 None 表示全屏截图。image 表示模型这次拿到的是图片。"""
    view = {"at": time.monotonic(), "image": image, "elements": elements}
    if hwnd is None:
        view["windows"] = _stacked_windows()
    else:
        hwnd = int(hwnd)
        view["rect"] = _rect(hwnd)
    _views.pop(hwnd, None)
    _views[hwnd] = view
    while len(_views) > _LIMIT:
        _views.pop(next(iter(_views)))


def saw_image(hwnd):
    """模型最近是用截图查看这个窗口的。"""
    views = [_views[key] for key in (None, hwnd) if key in _views]
    return bool(views) and max(views, key=lambda view: view["at"])["image"]


def has_record():
    return bool(_views)


def acknowledge(hwnd, changes, old):
    """
    把已经告诉模型的变化并入记录，之后点击这些位置不算过期。

    没有告诉模型的不并入：超出列出上限的控件、只是换了位置的控件（附有截图时除外），
    以及这次操作之前就已发生、模型还没看到的变化。
    """
    hwnd = int(hwnd)
    new, shown = changes["elements"], bool(changes["images"])
    screen, view = _views.get(None), _views.get(hwnd)
    if screen and changes["windows"]:
        known = {item["hwnd"]: item for item in screen["windows"]}
        screen["windows"] = [
            known.get(item["hwnd"], item) for item in _stacked_windows()
            if item["hwnd"] in known or item["hwnd"] in changes["windows"]
        ]
    if not view:
        return
    if shown:
        view.update(at=time.monotonic(), image=True)
    if view["elements"] is None or old is None or new is None:
        return
    known = view["elements"]
    for key in old:
        if key not in new:
            known.pop(key, None)
    for key, info in new.items():
        if key in changes["unlisted"]:
            continue
        before = old.get(key)
        if before is None or shown and before["boundingRect"] != info["boundingRect"]:
            known[key] = info
        elif (before["name"], before["controlType"]) != (info["name"], info["controlType"]):
            known[key] = {**info, "boundingRect": known.get(key, info)["boundingRect"]}


def _target_at(elements, x, y):
    """坐标处最小的可操作控件。"""
    best = None
    for info in elements.values():
        rect = info["boundingRect"]
        if (info["controlTypeName"] in _INTERACTIVE_TYPES and not info.get("isOffscreen")
                and rect["x"] <= x < rect["x"] + rect["width"]
                and rect["y"] <= y < rect["y"] + rect["height"]):
            area = rect["width"] * rect["height"]
            if best is None or area < best[0]:
                best = (area, info)
    return best and best[1]


def _shifted(elements, dx, dy):
    """窗口整体移动后，把记录中的控件移到新位置。"""
    return elements and {
        key: {**info, "boundingRect": {
            **info["boundingRect"],
            "x": info["boundingRect"]["x"] + dx, "y": info["boundingRect"]["y"] + dy}}
        for key, info in elements.items()
    }


def _identity(info):
    return info and (info["controlType"], info["name"], info.get("automationId") or "")


def _label(info):
    return f"{info['controlType']} \"{info['name']}\"" if info else "没有可操作控件的位置"


def _reject(message):
    raise ScreenPilotError(
        "COORDINATE_STALE", f"坐标已过期，没有点击：{message}", retryable=True)


def _window_at(windows, x, y):
    for item in windows:
        left, top, right, bottom = item["rect"]
        if left <= x < right and top <= y < bottom:
            return item
    return None


def _moved(title, old, new):
    if any(new[i + 2] - new[i] != old[i + 2] - old[i] for i in (0, 1)):
        return f"{title}在上次查看后改变了大小。请重新查看。"
    return (
        f"{title}在上次查看后从 ({old[0]},{old[1]}) 移到了 ({new[0]},{new[1]})，"
        "原来的位置现在是 ({x}, {y})。")


def _check_on_screen(hwnd, x, y, screen, explicit):
    """最近看的是全屏截图：核对这里是否还是当时的窗口。指定了 hwnd 时点击不受遮挡影响。"""
    current = _stacked_windows()
    if explicit:
        before, now = (
            next((item for item in items if item["hwnd"] == hwnd), None)
            for items in (screen["windows"], current))
    else:
        before, now = _window_at(screen["windows"], x, y), _window_at(current, x, y)
    if not before or not now or before == now:
        return
    if screen.get("confirmed") == (x, y, now["hwnd"], now["rect"]):
        return
    if before["hwnd"] != now["hwnd"]:
        message = f"截图时这里是窗口“{before['title']}”，现在是“{now['title']}”。请重新截图。"
    elif before["rect"] != now["rect"]:
        message = _moved(f"窗口“{now['title']}”", before["rect"], now["rect"]).format(
            x=x + now["rect"][0] - before["rect"][0], y=y + now["rect"][1] - before["rect"][1])
        # 只更新这个窗口的位置；其他窗口的变化还没有告诉模型
        screen["windows"] = [now if item["hwnd"] == now["hwnd"] else item for item in screen["windows"]]
    else:
        return
    screen["confirmed"] = (x, y, now["hwnd"], now["rect"])
    _reject(message)


def _check_not_covered(hwnd, x, y, elements):
    """没有指定窗口，而这里现在是一个没看过的窗口：可能是它盖住了刚才查看的窗口。"""
    import win32gui
    import win32process

    key = max((key for key in _views if key), key=lambda key: _views[key]["at"], default=None)
    if key is None or key == hwnd or not win32gui.IsWindow(key):
        return
    left, top, right, bottom = _views[key]["rect"]
    # 下拉列表、菜单是同一进程的独立窗口，其中的控件已随所属窗口列出
    if (left <= x < right and top <= y < bottom
            and win32process.GetWindowThreadProcessId(key)[1] != win32process.GetWindowThreadProcessId(hwnd)[1]):
        if hwnd in _views:
            _views[hwnd]["at"] = time.monotonic()  # 保留旧记录，窗口里的变化仍会核对
        else:
            remember(hwnd, elements)
        _reject(
            f"上次查看的窗口“{win32gui.GetWindowText(key)}”在这里被“{win32gui.GetWindowText(hwnd)}”盖住了。"
            f"要点击原来的窗口，请提供 hwnd={key}。")


def check_point(hwnd, x, y, elements, *, relative=False, explicit=True):
    """
    核对点击位置。hwnd 为实际会被点到的顶层窗口，elements 为该窗口现在的控件，
    explicit 表示调用方指定了窗口，而不是由坐标推断。
    不一致时抛出 COORDINATE_STALE。只把这一处记为已确认，原样重发会放行，其他位置照旧核对。
    """
    hwnd = int(hwnd)
    view, screen = _views.get(hwnd), _views.get(None)
    if screen and (view is None or screen["at"] > view["at"]):
        if not relative:
            _check_on_screen(hwnd, x, y, screen, explicit)
        return
    if not explicit:
        _check_not_covered(hwnd, x, y, elements)
    if view is None:
        return

    rect, old_rect = _rect(hwnd), view["rect"]
    resized = any(rect[i + 2] - rect[i] != old_rect[i + 2] - old_rect[i] for i in (0, 1))
    if rect != old_rect and (resized or not relative):
        if resized:
            remember(hwnd, elements, image=view["image"])
        else:
            view["rect"] = rect
            view["elements"] = _shifted(view["elements"], rect[0] - old_rect[0], rect[1] - old_rect[1])
        _reject(_moved("窗口", old_rect, rect).format(
            x=x + rect[0] - old_rect[0], y=y + rect[1] - old_rect[1]))
    if view["elements"] is None or elements is None:
        return
    if relative:
        before = _target_at(view["elements"], x + old_rect[0], y + old_rect[1])
        now = _target_at(elements, x + rect[0], y + rect[1])
    else:
        before, now = _target_at(view["elements"], x, y), _target_at(elements, x, y)
    confirmed = (x, y, relative, _identity(now))
    if _identity(before) != _identity(now) and view.get("confirmed") != confirmed:
        view["confirmed"] = confirmed
        _reject(f"上次查看时这里是 {_label(before)}，现在是 {_label(now)}。确认目标后可以重新发送。")


def clear_views():
    _views.clear()
