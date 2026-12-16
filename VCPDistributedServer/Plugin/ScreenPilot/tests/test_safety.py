# -*- coding: utf-8 -*-
"""目标不明确、窗口无响应或没有读完时的行为，不操作桌面。"""

import unittest
from unittest import mock

from PIL import Image

import screen_pilot
from screenpilot_core import diff, native, uia
from screenpilot_core.errors import ScreenPilotError
from screenpilot_core.interaction import run_fallback

HWND = 100


class Node:
    """只有名称和层级的控件树。"""
    ClassName = FrameworkId = AutomationId = HelpText = AccessKey = AcceleratorKey = ""
    ProcessId = NativeWindowHandle = 0
    IsEnabled, IsOffscreen, IsKeyboardFocusable, HasKeyboardFocus = True, False, False, False
    BoundingRectangle = mock.Mock(left=0, top=0, width=lambda: 10, height=lambda: 10)

    def __init__(self, name, kind="GroupControl", child=None, number=0):
        self.Name, self.ControlTypeName, self.child, self.number = name, kind, child, number

    def GetRuntimeId(self):
        return [self.number]

    def GetChildren(self):
        return [self.child] if self.child else []

    def patterns(self):
        return []

    def live(self):
        return self


def chain(depth):
    node = Node("目标", "ButtonControl", number=depth)
    for number in range(depth - 1, -1, -1):
        node = Node("", child=node, number=number)
    return node


class SafetyTests(unittest.TestCase):
    def setUp(self):
        uia.clear_element_cache()

    def find(self, depth, **selector):
        with mock.patch.object(uia.uia_tree, "awaken"), \
                mock.patch.object(uia.uia_tree, "read_tree", return_value=chain(depth)), \
                mock.patch("win32gui.IsWindow", return_value=True):
            return uia.resolve_element(HWND, selector)[1]

    def test_deep_controls_are_found_and_unread_depth_is_not_absence(self):
        self.assertEqual(self.find(60, name="目标")["depth"], 60)
        with self.assertRaises(ScreenPilotError) as caught:
            self.find(uia._FULL_DEPTH + 1, name="目标")
        self.assertEqual(caught.exception.code, "SCAN_INCOMPLETE")
        with self.assertRaises(ScreenPilotError) as caught:
            self.find(60, name="没有")
        self.assertEqual(caught.exception.code, "ELEMENT_NOT_FOUND")

    def test_failed_read_is_not_absence(self):
        with mock.patch.object(Node, "GetChildren", side_effect=OSError("读取失败")):
            with self.assertRaises(ScreenPilotError) as caught:
                self.find(2, name="目标")
        self.assertEqual(caught.exception.code, "SCAN_INCOMPLETE")

    def test_numbers_do_not_repeat_after_a_worker_restart(self):
        first = self.find(2, name="目标")["number"]
        uia.clear_element_cache()
        with mock.patch.dict("os.environ", {"SCREENPILOT_WORKER_RESTARTS": "1"}):
            self.assertEqual(self.find(2, name="目标")["number"], first + 1000)

    def test_closed_windows_are_forgotten(self):
        uia._numbers[1] = uia._oversized[1] = {}
        with mock.patch("win32gui.IsWindow", side_effect=lambda hwnd: hwnd != 1):
            uia._forget_closed_windows()
        self.assertNotIn(1, {**uia._numbers, **uia._oversized})

    def test_stale_reference_does_not_fall_back_to_text(self):
        def stale():
            return {"status": "error", "error": "已改变", "errorDetails": {"code": "ELEMENT_STALE"}}
        ocr = mock.Mock(return_value={"status": "success"})
        with self.assertRaises(ScreenPilotError) as caught:
            run_fallback(["uia", "ocr"], {"uia": stale, "ocr": ocr})
        self.assertEqual(caught.exception.code, "ELEMENT_STALE")
        ocr.assert_not_called()
        missing = {"status": "error", "error": "无", "errorDetails": {"code": "ELEMENT_NOT_FOUND"}}
        self.assertEqual(run_fallback(["uia", "ocr"], {"uia": lambda: missing, "ocr": ocr})[1], "ocr")

    def press(self, action, style, posted=1):
        with mock.patch.object(native, "window_class", return_value="Button"), \
                mock.patch.object(native, "_user32") as user32:
            user32.GetWindowLongW.return_value = style
            user32.PostMessageW.return_value = posted
            return native.perform(1, 2, action), user32.PostMessageW.called

    def test_button_messages_match_the_kind_of_button(self):
        self.assertEqual(self.press("invoke", 0), ("BM_CLICK", True))
        self.assertEqual(self.press("toggle", 3), ("BM_CLICK", True))
        self.assertEqual(self.press("select", 9), ("BM_CLICK", True))
        self.assertEqual(self.press("toggle", 0), (None, False))
        self.assertEqual(self.press("select", 0), (None, False))
        self.assertEqual(self.press("invoke", 0, posted=0), (None, True))

    def test_unresponsive_window_is_not_observed(self):
        with mock.patch.object(native, "is_responding", return_value=False), \
                mock.patch("win32gui.IsWindow", return_value=True), \
                mock.patch.object(screen_pilot, "_capture_window_gdi") as capture:
            report = screen_pilot._ChangeReport(HWND)
            self.assertIsNone(report.before())
            self.assertIn("没有响应", report.after({"elements": {}})[0]["text"])
            capture.assert_not_called()

    def test_captured_view_is_recorded_before_the_next_command(self):
        order = []
        screen_pilot._deferred.append(lambda: order.append("记录"))
        with mock.patch.dict(screen_pilot.COMMAND_MAP, {"probe": lambda _: order.append("指令")}):
            screen_pilot.dispatch_command("probe", {})
        self.assertEqual(order, ["记录", "指令"])
        self.assertEqual(screen_pilot._deferred, [])

    def test_result_type_does_not_depend_on_the_observation(self):
        def click(_):
            return {"status": "success", "result": "已点击"}
        with mock.patch.object(screen_pilot, "_operated_window", return_value=HWND), \
                mock.patch.object(screen_pilot._ChangeReport, "before", return_value=None):
            texts = [part["text"] for part in screen_pilot._run_with_changes(click, {})["result"]["content"]]
        self.assertEqual(texts, ["已点击", "界面变化: 未能查看变化"])

    def test_resized_and_blank_pictures(self):
        small, large = Image.new("RGB", (100, 50)), Image.new("RGB", (120, 60), "red")
        self.assertEqual(diff.changed_regions(small, large), [(0, 0, 120, 60)])
        self.assertTrue(diff.is_blank(small))
        with mock.patch.object(uia, "snapshot", return_value={}), \
                mock.patch.object(uia, "_process_windows", return_value={HWND: ""}):
            before = uia.observe_before(HWND, lambda: small)
            self.assertIn("未能比较", uia.describe_changes(HWND, before)["text"])


if __name__ == "__main__":
    unittest.main()
