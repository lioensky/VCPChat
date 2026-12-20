"""OmniParser v2 icon_detect: raw single-class YOLO11 export, no embedded NMS."""
from functools import lru_cache
from pathlib import Path
import os
import numpy as np

MODEL = Path(os.environ.get('LOCALAPPDATA', Path.home())) / 'VCP/ScreenPilot/icon_detect/model.onnx'


@lru_cache(maxsize=1)
def session():
    from .vision_runtime import Session
    return Session(str(MODEL))


def decode(raw, size, scale, left, top):
    import cv2
    if raw.ndim != 3 or raw.shape[:2] != (1, 5):
        raise ValueError('expected [1,5,N] raw YOLOv8')
    rows = raw[0].T.astype(np.float32)
    rows = rows[(rows[:, 4] >= .15) & np.isfinite(rows).all(axis=1)]
    if not len(rows):
        return []
    boxes = rows[:, :4].copy()
    boxes[:, :2] -= boxes[:, 2:] / 2
    boxes[:, :2] -= [left, top]
    boxes /= scale
    indices = cv2.dnn.NMSBoxes(boxes.tolist(), rows[:, 4].tolist(), .149, .45)
    result = []
    for i in np.asarray(indices).flatten():
        x, y, w, h = boxes[i]
        box = (max(0, round(x)), max(0, round(y)), min(size[0], round(x+w)), min(size[1], round(y+h)))
        if box[2]-box[0] >= 5 and box[3]-box[1] >= 5:
            result.append(box)
    return result[:120]


def detect(image):
    if not MODEL.is_file():
        return [], 'missing'
    import cv2
    net = session()
    inp = net.get_inputs()[0]
    h, w = [v if isinstance(v, int) else 1280 for v in inp.shape[-2:]]
    scale = min(w/image.width, h/image.height)
    rw, rh = max(1, round(image.width*scale)), max(1, round(image.height*scale))
    left, top = (w-rw)//2, (h-rh)//2
    canvas = np.full((h, w, 3), 114, np.uint8)
    canvas[top:top+rh, left:left+rw] = cv2.resize(np.asarray(image.convert('RGB')), (rw, rh))
    dtype = np.float16 if inp.type == 'tensor(float16)' else np.float32
    tensor = np.ascontiguousarray(canvas.transpose(2, 0, 1)[None], dtype=dtype) / 255
    raw = net.run(None, {inp.name: tensor})[0]
    return decode(raw, image.size, scale, left, top), net.get_providers()[0]
