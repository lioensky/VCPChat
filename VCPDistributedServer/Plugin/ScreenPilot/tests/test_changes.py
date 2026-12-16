# -*- coding: utf-8 -*-
"""操作后界面变化说明的离线测试，不操作桌面。"""

import unittest
from unittest import mock

from PIL import Image

import screen_pilot
from screenpilot_core import uia, uia_tree

HWND = 100


def element(number, name, kind="Button", **state):
    return {"number": number, "name": name, "controlType": kind, "isEnabled": True, **state}


class ChangeTests(unittest.TestCase):
    def changes(self, old, new, *, images=(None, None), windows=({HWND: "窗口"}, {HWND: "窗口"}), **options):
        before = {"windows": windows[0], "elements": old, "image": images[0],
                  "capture": lambda: images[1]}
        with mock.patch.object(uia, "snapshot", return_value=new), \
                mock.patch.object(uia, "_process_windows", return_value=windows[1]), \
                mock.patch("win32gui.GetWindowRect", return_value=(1000, 500, 1100, 600)):
            return uia.describe_changes(HWND, before, **options)["text" if not options else "images"]

    def test_lists_changed_added_and_removed_controls(self):
        old = {"a": element(1, "搜索", isEnabled=False), "b": element(2, "说明", "Text")}
        new = {"a": element(1, "搜索"), "c": element(3, "关键词", "Edit", value="版权")}
        text = self.changes(old, new)
        self.assertIn('变化: [1] Button "搜索"（原为 "搜索 [已禁用]"）', text)
        self.assertIn('新增: [3] Edit "关键词" 值="版权"', text)
        self.assertIn("消失: [2]，共 1 项", text)

    def test_new_and_closed_windows(self):
        same = {"a": element(1, "确定")}
        text = self.changes(same, same, windows=({HWND: "窗口"}, {200: "另存为"}))
        self.assertIn('新窗口: "另存为" hwnd=200', text)
        self.assertIn("当前窗口已关闭", text)

    def test_self_drawn_content_is_found_by_comparing_pictures(self):
        blank = Image.new("RGB", (100, 100))
        drawn = blank.copy()
        drawn.paste((255, 0, 0), (10, 20, 40, 60))
        same = {"a": element(1, "画布", "Pane")}
        self.assertIn("画面区域 (1010,520 30×40) 变了", self.changes(same, same, images=(blank, drawn)))
        self.assertIn("没有观察到变化", self.changes(same, same, images=(blank, blank)))
        # 控件太多读不全时改为只比较画面
        self.assertIn("画面区域 (1010,520 30×40) 变了", self.changes(None, None, images=(blank, drawn)))
        self.assertIn("画面没有变化", self.changes(None, None, images=(blank, blank)))

    def test_capture_of_unscaled_window_is_stretched(self):
        image = Image.new("RGB", (200, 100))
        image.paste((255, 255, 255), (10, 10, 100, 50))
        full = Image.new("RGB", (200, 100), (255, 255, 255))
        with mock.patch("win32api.MonitorFromWindow", return_value=1), \
                mock.patch.object(screen_pilot.ctypes, "windll") as windll:
            windll.user32.GetDpiForWindow.return_value = 96

            def monitor_dpi(_, __, x, ___):
                x._obj.value = 192
            windll.shcore.GetDpiForMonitor.side_effect = monitor_dpi
            stretched = screen_pilot._stretch_unscaled_window(HWND, image)
            self.assertEqual(stretched.size, (200, 100))
            self.assertEqual(stretched.getpixel((190, 90)), (255, 255, 255))
            # 画面已经铺满窗口时保持原样
            self.assertIs(screen_pilot._stretch_unscaled_window(HWND, full), full)

    def test_reference_without_match_is_rejected(self):
        uia.clear_element_cache()
        with self.assertRaises(uia.ScreenPilotError) as caught:
            uia.resolve_element(HWND, {"elementId": "[4]", "matchMode": "exact", "index": 1})
        self.assertEqual(caught.exception.code, "ELEMENT_STALE")

    def test_separate_changes_are_cropped_separately(self):
        blank = Image.new("RGB", (800, 600))
        drawn = blank.copy()
        drawn.paste((255, 0, 0), (100, 100, 140, 120))
        drawn.paste((0, 255, 0), (600, 500, 630, 540))
        drawn.paste((255, 255, 255), (300, 300, 302, 330))  # 输入光标
        same = {"a": element(1, "画布", "Pane")}
        images = self.changes(same, same, images=(blank, drawn), with_images=True)
        self.assertEqual(
            [(x, y, part.size) for x, y, part in images],
            [(1576, 976, (78, 88)), (1076, 576, (88, 68))])
        drawn.paste((0, 0, 255), (0, 0, 780, 580))
        images = self.changes(same, same, images=(blank, drawn), with_images=True)
        self.assertEqual([part.size for _, _, part in images], [(800, 600)])

    def test_text_that_flashes_by_is_reported(self):
        same, flash = {"a": element(1, "保存")}, {"a": element(1, "保存"), "b": element(2, "余额不足", "Text")}
        readings = iter([flash, same, same, same, same, same, same, same])
        before = {"windows": {HWND: ""}, "elements": same, "image": None, "capture": None}
        with mock.patch.object(uia, "snapshot", side_effect=lambda _: next(readings)), \
                mock.patch.object(uia, "_process_windows", return_value={HWND: ""}):
            self.assertIn('曾短暂出现: [2] Text "余额不足"', uia.describe_changes(HWND, before)["text"])

    def test_input_commands_report_changes_and_can_opt_out(self):
        def click(_):
            return {"status": "success", "result": "已点击"}
        note = [{"type": "text", "text": "界面变化: 略"}]
        with mock.patch.object(screen_pilot, "REPORT_CHANGES", (click,)), \
                mock.patch.dict(screen_pilot.COMMAND_MAP, {"clickat": click}), \
                mock.patch.object(screen_pilot, "_operated_window", return_value=HWND), \
                mock.patch.object(screen_pilot._ChangeReport, "before", return_value={"elements": {}}), \
                mock.patch.object(screen_pilot._ChangeReport, "after", return_value=note):
            reply = screen_pilot.dispatch_command("ClickAt", {"x": 1, "y": 2})
            self.assertEqual([part["text"] for part in reply["result"]["content"]], ["已点击", "界面变化: 略"])
            reply = screen_pilot.dispatch_command("ClickAt", {"x": 1, "reportChanges": "false"})
            self.assertEqual(reply["result"], "已点击")

    def test_interact_keeps_the_target_text_when_only_type_is_given(self):
        with mock.patch.object(screen_pilot, "cmd_ui_action", side_effect=lambda a: {
                "status": "success", "result": {"content": [{"type": "text", "text": "已执行"}]}}) as action:
            screen_pilot.cmd_interact({"hwnd": HWND, "controlType": "Button", "text": "保存", "channels": "uia"})
        self.assertEqual(action.call_args.args[0]["name"], "保存")

    def test_standard_edit_is_not_reported_as_a_document(self):
        def kind(number, class_name):
            element = mock.Mock(CachedControlType=number)
            element.GetCachedPropertyValue.return_value = class_name
            return uia_tree.CachedControl(element).ControlTypeName
        self.assertEqual(kind(50030, "Edit"), "EditControl")
        self.assertEqual(kind(50030, "Chrome_RenderWidgetHostHWND"), "DocumentControl")
        self.assertEqual(kind(50000, "Button"), "ButtonControl")

    def test_expand_activates_the_window_only_when_it_has_no_effect(self):
        for states, attempts in (([1], 1), ([0] * 50, 2)):
            pattern = mock.Mock()
            type(pattern).ExpandCollapseState = mock.PropertyMock(side_effect=states)
            control = mock.Mock(**{"GetExpandCollapsePattern.return_value": pattern})
            with mock.patch.object(uia_tree, "focus_allowed") as allowed:
                used = uia._perform_pattern(control, {}, "expand", None, {})
            self.assertEqual(pattern.Expand.call_count, attempts)
            self.assertEqual(allowed.called, attempts == 2)
            self.assertEqual("已激活窗口" in used, attempts == 2)

    def test_failed_observation_does_not_affect_the_action(self):
        with mock.patch.object(uia, "observe_before", side_effect=OSError("窗口已关闭")):
            self.assertIsNone(screen_pilot._ChangeReport(HWND).before())


if __name__ == "__main__":
    unittest.main()
