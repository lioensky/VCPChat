# -*- coding: utf-8 -*-
"""RapidOCR 常驻引擎、图像预处理与坐标归一化。"""

import os

from .geometry import image_point_to_screen

_THREADS = min(4, os.cpu_count() or 4)
_engine = None


def _create_engine():
    from .vision_runtime import runtime, Session
    runtime()
    from rapidocr_onnxruntime import RapidOCR, utils
    # RapidOCR 1.2.3 binds the constructor in utils. Avoid patching ORT globally.
    original = utils.InferenceSession
    utils.InferenceSession = Session
    try:
        return RapidOCR()
    finally:
        utils.InferenceSession = original


def get_engine(debug_log=None):
    """延迟初始化 RapidOCR；常驻 Worker 生命周期内复用。"""
    global _engine
    if _engine is None:
        _engine = _create_engine()
        if debug_log:
            debug_log("RapidOCR 引擎已初始化")
    return _engine


def run_ocr(img, capture_rect=None, *, min_confidence=0.0, debug_log=None):
    """
    对 PIL Image 执行 OCR。

    ``capture_rect`` 是图像实际对应的物理屏幕区域；存在时，
    clickablePoint 返回 screenPhysical 坐标。
    """
    import numpy as np

    engine = get_engine(debug_log)
    rgb = img if img.mode == 'RGB' else img.convert('RGB')
    result, _ = engine(np.asarray(rgb))
    if not result:
        return []

    blocks = []
    for item in result:
        bbox_points, text, confidence = item
        confidence = float(confidence)
        if confidence < float(min_confidence):
            continue

        xs, ys = zip(*bbox_points)
        x_min, x_max = int(min(xs)), int(max(xs))
        y_min, y_max = int(min(ys)), int(max(ys))
        center_x = (x_min + x_max) // 2
        center_y = (y_min + y_max) // 2

        block = {
            "text": text,
            "confidence": round(confidence, 3),
            "boundingBox": {
                "x": x_min,
                "y": y_min,
                "width": x_max - x_min,
                "height": y_max - y_min,
            },
            "imagePoint": {
                "x": center_x,
                "y": center_y,
                "space": "imagePixel",
            },
        }

        if capture_rect:
            screen_x, screen_y = image_point_to_screen(
                center_x, center_y, capture_rect
            )
            block["clickablePoint"] = {
                "x": screen_x,
                "y": screen_y,
                "space": "screenPhysical",
            }
        else:
            block["clickablePoint"] = {
                "x": center_x,
                "y": center_y,
                "space": "imagePixel",
            }
        blocks.append(block)

    return blocks


def reset_engine():
    """供测试或 Worker 重建时显式释放引擎引用。"""
    global _engine
    _engine = None