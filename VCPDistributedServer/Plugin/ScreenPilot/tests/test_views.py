# -*- coding: utf-8 -*-
"""过期坐标检查的离线测试，不操作桌面。"""

import unittest
from unittest import mock

from screenpilot_core import views

HWND = 100


def button(name, x, y, kind="Button"):
    return {"name": name, "controlType": kind, "controlTypeName": kind + "Control", "isOffscreen": False,
            "boundingRect": {"x": x, "y": y, "width": 80, "height": 30}}


def changes(elements, images=(), windows=(), unlisted=()):
    return {"elements": elements, "images": images, "windows": windows, "unlisted": unlisted}


class StaleCoordinateTests(unittest.TestCase):
    def setUp(self):
        views.clear_views()
        self.rect = (0, 0, 800, 600)
        patcher = mock.patch.object(views, "_rect", side_effect=lambda _: self.rect)
        patcher.start()
        self.addCleanup(patcher.stop)

    def check(self, x, y, elements, **options):
        try:
            views.check_point(HWND, x, y, elements, **options)
            return None
        except views.ScreenPilotError as error:
            self.assertEqual(error.code, "COORDINATE_STALE")
            return error.message

    def test_click_without_a_recorded_view_is_allowed(self):
        self.assertIsNone(self.check(10, 10, {}))

    def test_unchanged_target_is_allowed(self):
        elements = {1: button("保存", 0, 0), 2: button("取消", 100, 0)}
        views.remember(HWND, elements)
        # 其他位置变化、控件重建但名称相同，都不影响这个目标
        self.assertIsNone(self.check(10, 10, {9: button("保存", 0, 0), 3: button("删除", 100, 0)}))

    def test_moved_window_gives_the_new_position_then_accepts_it(self):
        elements = {1: button("保存", 0, 0)}
        views.remember(HWND, elements)
        self.rect = (50, 20, 850, 620)
        moved = {1: button("保存", 50, 20)}
        self.assertIsNone(self.check(10, 10, moved, relative=True))
        self.assertIn("现在是 (60, 30)", self.check(10, 10, moved))
        self.assertIsNone(self.check(60, 30, moved))

    def test_rejecting_one_point_does_not_confirm_the_others(self):
        views.remember(HWND, {1: button("保存", 0, 0), 2: button("取消", 300, 0)})
        now = {3: button("删除", 0, 0), 4: button("清空", 300, 0)}
        self.assertIsNotNone(self.check(10, 10, now))
        self.assertIsNone(self.check(10, 10, now))
        self.assertIn("清空", self.check(310, 10, now))

    def test_change_during_a_move_is_still_reported(self):
        views.remember(HWND, {1: button("保存", 0, 0)})
        left, top, right, bottom = self.rect
        self.rect = (left + 50, top, right + 50, bottom)
        now = {1: button("删除", 50, 0)}
        self.assertIn("(60, 10)", self.check(10, 10, now))
        self.assertIn("删除", self.check(60, 10, now))

    def test_same_name_with_another_identifier_is_a_different_target(self):
        views.remember(HWND, {1: {**button("删除", 0, 0), "automationId": "row1"}})
        self.assertIsNotNone(self.check(10, 10, {1: {**button("删除", 0, 0), "automationId": "row2"}}))

    def test_resized_window_is_rejected_even_for_relative_points(self):
        views.remember(HWND, {1: button("保存", 0, 0)})
        self.rect = (0, 0, 900, 600)
        self.assertIn("改变了大小", self.check(10, 10, {1: button("保存", 0, 0)}, relative=True))

    def test_window_seen_earlier_that_now_covers_the_latest_one(self):
        views.remember(300, {1: button("确定", 0, 0)})
        views.remember(HWND, {1: button("保存", 0, 0)})
        with mock.patch("win32gui.IsWindow", return_value=True), \
                mock.patch("win32gui.GetWindowText", side_effect=lambda hwnd: f"窗口{hwnd}"), \
                mock.patch("win32process.GetWindowThreadProcessId", side_effect=lambda hwnd: (0, hwnd)):
            with self.assertRaises(views.ScreenPilotError) as caught:
                views.check_point(300, 10, 10, {1: button("确定", 0, 0)}, explicit=False)
            self.assertIn(f"hwnd={HWND}", caught.exception.message)
            views.check_point(300, 10, 10, {1: button("确定", 0, 0)}, explicit=False)

    def test_different_target_is_rejected_once(self):
        views.remember(HWND, {1: button("取消", 0, 0)})
        now = {1: button("删除", 0, 0)}
        self.assertIn('这里是 Button "取消"，现在是 Button "删除"', self.check(10, 10, now))
        self.assertIsNone(self.check(10, 10, now))

    def test_change_already_reported_to_the_model_is_accepted(self):
        old, new = {1: button("播放", 0, 0)}, {1: button("暂停", 0, 0)}
        views.remember(HWND, old)
        views.acknowledge(HWND, changes(new), old)
        self.assertIsNone(self.check(10, 10, new))

    def test_only_reported_changes_are_accepted(self):
        old = {1: button("取消", 0, 0), 2: button("打开", 100, 0)}
        new = {1: button("取消", 100, 100), 2: button("打开", 0, 0), 3: button("菜单项", 200, 0),
               4: button("未列出", 300, 0)}
        views.remember(HWND, old)
        views.acknowledge(HWND, changes(new, unlisted={4}), old)
        self.assertIsNone(self.check(210, 10, new))
        self.assertIn('现在是 Button "打开"', self.check(10, 10, new))
        views.remember(HWND, old)
        views.acknowledge(HWND, changes(new, unlisted={4}), old)
        self.assertIn('现在是 Button "未列出"', self.check(310, 10, new))
        # 附有变化区域截图时，位置变化也已看到
        views.remember(HWND, old)
        views.acknowledge(HWND, changes(new, images=["图"]), old)
        self.assertIsNone(self.check(10, 10, new))

    def test_change_before_the_last_action_is_still_unseen(self):
        views.remember(HWND, {1: button("取消", 0, 0), 2: button("勾选", 100, 0)})
        before = {1: button("删除", 0, 0), 2: button("勾选", 100, 0)}
        views.acknowledge(HWND, changes(before, images=["图"]), before)
        self.assertIn('现在是 Button "删除"', self.check(10, 10, before))

    def test_self_drawn_content_is_not_judged(self):
        views.remember(HWND, {})
        self.assertIsNone(self.check(10, 10, {}))
        self.assertIsNone(self.check(10, 10, None))

    def test_windows_seen_in_a_full_screen_capture(self):
        below = {"hwnd": HWND, "rect": (0, 0, 800, 600), "title": "记事本"}
        above = {"hwnd": 200, "rect": (0, 0, 300, 300), "title": "通知"}
        moved = {**below, "rect": (50, 20, 850, 620)}
        with mock.patch.object(views, "_stacked_windows") as stacked:
            stacked.return_value = [below]
            views.remember(None, None, image=True)
            self.assertIsNone(self.check(10, 10, {}, explicit=False))
            stacked.return_value = [above, below]
            self.assertIsNone(self.check(10, 10, {}))  # 指定了窗口，不受遮挡影响
            self.assertIsNone(self.check(500, 500, {}, explicit=False))
            self.assertIn("“记事本”，现在是“通知”", self.check(10, 10, {}, explicit=False))
            self.assertIsNone(self.check(10, 10, {}, explicit=False))
            stacked.return_value = [moved]
            self.assertIn("现在是 (60, 30)", self.check(10, 10, {}))

    def test_window_opened_by_the_action_and_reported(self):
        main = {"hwnd": HWND, "rect": (0, 0, 800, 600), "title": "记事本"}
        menu = {"hwnd": 200, "rect": (0, 0, 300, 300), "title": "菜单"}
        other = {"hwnd": 300, "rect": (400, 0, 600, 300), "title": "其他软件"}
        with mock.patch.object(views, "_stacked_windows", return_value=[main]) as stacked:
            views.remember(None, None, image=True)
            stacked.return_value = [menu, other, main]
            views.acknowledge(HWND, changes(None, windows=[200]), None)
            self.assertIsNone(self.check(10, 10, {}, explicit=False))
            self.assertIn("“其他软件”", self.check(410, 10, {}, explicit=False))


if __name__ == "__main__":
    unittest.main()
