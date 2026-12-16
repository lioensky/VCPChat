# -*- coding: utf-8 -*-
"""串行批量调用的离线测试，不操作桌面。"""

import unittest
from unittest import mock

import screen_pilot


class SerialCallTests(unittest.TestCase):
    def run_batch(self, request, replies=None):
        calls = []

        def dispatch(command, params):
            calls.append((command, params))
            reply = (replies or {}).get(command, {"status": "success", "result": f"{command} ok"})
            if isinstance(reply, Exception):
                raise reply
            return reply

        with mock.patch.object(screen_pilot, "dispatch_command", dispatch), \
                mock.patch.object(screen_pilot.time, "sleep") as sleep:
            response = screen_pilot.process_request(request)
        self.assertEqual(response["status"], "success")
        return calls, response["result"], sleep

    def test_steps_run_in_number_order_with_delay(self):
        request = {"command10": "C", "command2": "B", "command1": "A"}
        calls, result, sleep = self.run_batch(request)
        self.assertEqual([c for c, _ in calls], ["A", "B", "C"])
        self.assertEqual([c.args for c in sleep.call_args_list], [(1,), (1,)])
        self.assertEqual((result["successCount"], result["totalCommands"], result["skipped"]), (3, 3, []))

    def test_parameter_number_must_match_exactly(self):
        calls, _, _ = self.run_batch({"command1": "A", "x1": "5", "command11": "B", "x11": "7"})
        self.assertEqual(calls, [("A", {"x": "5"}), ("B", {"x": "7"})])

    def test_window_without_number_is_shared(self):
        calls, _, _ = self.run_batch({
            "hwnd": "42", "intent": "说明", "text": "未编号",
            "command1": "ClickAt", "x1": "1", "y1": "2",
            "command2": "TypeText", "text2": "你好", "windowTitle2": "记事本",
        })
        self.assertEqual(calls[0][1], {"x": "1", "y": "2", "hwnd": "42"})
        # 该步自己指定了窗口，不能再混入共用的 hwnd（hwnd 优先级更高）
        self.assertEqual(calls[1][1], {"text": "你好", "windowTitle": "记事本"})

    def test_stops_at_first_failure_and_lists_skipped(self):
        for reply in ({"status": "error", "error": "没有找到按钮"}, ValueError("没有找到按钮")):
            calls, result, _ = self.run_batch(
                {"command1": "A", "command2": "B", "command3": "C", "command4": "D"}, {"B": reply})
            self.assertEqual([c for c, _ in calls], ["A", "B"])
            self.assertEqual((result["successCount"], result["skipped"]), (1, [3, 4]))
            text = "\n".join(part["text"] for part in result["content"])
            self.assertIn("1/4 成功，未执行的指令: 3, 4", text)
            self.assertIn("没有找到按钮", text)

    def test_continue_on_error(self):
        calls, result, _ = self.run_batch(
            {"command1": "A", "command2": "B", "continueOnError": "true"}, {"A": {"status": "error", "error": "x"}})
        self.assertEqual([c for c, _ in calls], ["A", "B"])
        self.assertEqual((result["successCount"], result["skipped"]), (1, []))

    def test_step_text_and_images_reach_top_level_content(self):
        image = {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AA=="}}
        _, result, _ = self.run_batch({"command1": "A", "command2": "Shot"}, {
            "Shot": {"status": "success", "result": {
                "content": [{"type": "text", "text": "截图说明"}, image], "width": 10}},
        })
        self.assertIn(image, result["content"])
        self.assertIn({"type": "text", "text": "截图说明"}, result["content"])
        self.assertIn({"type": "text", "text": "A ok"}, result["content"])
        # 图片只传一份
        self.assertEqual(result["serialResults"][1]["result"]["result"], {"width": 10})


class MissingWindowTests(unittest.TestCase):
    def test_input_does_not_fall_back_to_foreground(self):
        with mock.patch.object(screen_pilot, "_resolve_hwnd", return_value=(None, "未找到符合条件的窗口。")), \
                mock.patch.dict("sys.modules", {"pyautogui": mock.Mock()}) as modules:
            typed = screen_pilot.cmd_type_text({"text": "你好", "windowTitle": "已关闭"})
            scrolled = screen_pilot.cmd_scroll_at({"direction": "down", "windowTitle": "已关闭"})
            self.assertEqual(modules["pyautogui"].mock_calls, [])
        for response in (typed, scrolled):
            self.assertEqual(response, {"status": "error", "error": "未找到符合条件的窗口。"})


if __name__ == "__main__":
    unittest.main()
