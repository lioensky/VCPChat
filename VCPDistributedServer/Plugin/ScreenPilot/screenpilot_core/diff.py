# -*- coding: utf-8 -*-
"""比较两张窗口画面，找出变化的区域。"""

_TILE = 16
_THRESHOLD = 8
_MAX_REGIONS = 4


def is_blank(image):
    """整张是同一种颜色，通常是游戏等窗口用这种方式截不到内容。"""
    return all(low == high for low, high in image.convert("RGB").getextrema())


def changed_regions(old, new):
    """
    返回变化区域 [(left, top, right, bottom)]，按面积从大到小；缺少画面时返回 None。

    分开的变化各自成框，避免两个角落的小变化框住整个窗口。输入光标闪烁不算变化。
    """
    import numpy as np
    from PIL import ImageChops

    if old is None or new is None:
        return None
    if old.size != new.size:
        return [(0, 0, new.width, new.height)]
    difference = np.asarray(ImageChops.difference(old.convert("RGB"), new.convert("RGB")))
    mask = (difference > _THRESHOLD).any(axis=2)
    if not mask.any():
        return []

    height, width = mask.shape
    padded = np.pad(mask, ((0, -height % _TILE), (0, -width % _TILE)))
    tiles = {
        tuple(key) for key in np.argwhere(
            padded.reshape(-1, _TILE, padded.shape[1] // _TILE, _TILE).any(axis=(1, 3))).tolist()
    }
    regions = []
    while tiles:
        pending = [tiles.pop()]
        group = list(pending)
        while pending:
            row, column = pending.pop()
            # 相隔一格以内的变化归为一处，一行文字不会拆成许多小块
            for r in range(row - 2, row + 3):
                for c in range(column - 2, column + 3):
                    if (r, c) in tiles:
                        tiles.remove((r, c))
                        pending.append((r, c))
                        group.append((r, c))
        top, left = min(r for r, _ in group) * _TILE, min(c for _, c in group) * _TILE
        part = mask[top:(max(r for r, _ in group) + 1) * _TILE, left:(max(c for _, c in group) + 1) * _TILE]
        rows, columns = np.flatnonzero(part.any(axis=1)), np.flatnonzero(part.any(axis=0))
        box = tuple(int(v) for v in (
            left + columns[0], top + rows[0], left + columns[-1] + 1, top + rows[-1] + 1))
        if box[2] - box[0] > 4 or box[3] - box[1] > 80:
            regions.append(box)
    regions.sort(key=_area, reverse=True)
    while len(regions) > _MAX_REGIONS:
        last = regions.pop()
        nearest = min(range(len(regions)), key=lambda i: _area(_union(regions[i], last)) - _area(regions[i]))
        regions[nearest] = _union(regions[nearest], last)
    return regions


def crops(image, regions, *, margin=24, whole_above=0.6):
    """按变化区域裁图，返回 [(left, top, 图片)]；变化覆盖大部分窗口时返回整张。"""
    boxes = [
        (max(0, l - margin), max(0, t - margin), min(image.width, r + margin), min(image.height, b + margin))
        for l, t, r, b in regions
    ]
    if sum(map(_area, boxes)) > whole_above * image.width * image.height:
        boxes = [(0, 0, image.width, image.height)]
    return [(box[0], box[1], image.crop(box)) for box in boxes]


def _area(box):
    return (box[2] - box[0]) * (box[3] - box[1])


def _union(a, b):
    return min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])
