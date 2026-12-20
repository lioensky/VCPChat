import secrets
import time
from PIL import Image, ImageDraw, ImageChops, ImageStat
from . import icons

_pending = None


def render(image, blocks, boxes, resolution):
    view = image.convert('RGB').copy()
    view.thumbnail({'720p': (1280, 720), '1080p': (1920, 1080)}[resolution], Image.Resampling.BILINEAR)
    sx, sy = view.width/image.width, view.height/image.height
    candidates = []
    for b in blocks:
        r = b['boundingBox']
        x, y = r['x'], r['y']
        candidates.append(((x, y, x+r['width'], y+r['height']), b['text'][:96]))
    for box in boxes:
        x, y, r, b = box
        if not any(x <= (a+c)/2 <= r and y <= (d+e)/2 <= b for (a,d,c,e), _ in candidates):
            candidates.append((box, '图标'))
    draw = ImageDraw.Draw(view)
    items = {}
    for (x,y,r,b), label in candidates[:200]:
        key = str(len(items)+1)
        items[key] = {'label': label, 'box': list(map(int, (x,y,r,b)))}
        draw.rectangle((x*sx,y*sy,r*sx,b*sy), outline='#00ffbc')
        pos = max(0,min(x*sx,view.width-24)), max(0,y*sy-12)
        draw.rectangle(draw.textbbox(pos,key), fill='black')
        draw.text(pos,key,fill='yellow')
    return view, items


def difference(a,b):
    return sum(ImageStat.Stat(ImageChops.difference(a,b)).mean)/3


def structure(a, b):
    import cv2
    import numpy as np
    def edges(im):
        return cv2.Sobel(np.asarray(im.convert('L')), cv2.CV_32F, 1, 0), cv2.Sobel(np.asarray(im.convert('L')), cv2.CV_32F, 0, 1)
    ax, ay = edges(a)
    bx, by = edges(b)
    energy = float(np.sum(ax*ax + ay*ay) * np.float64(np.sum(bx*bx + by*by)))
    return float(np.sum(ax*bx + ay*by)) / max(1., energy**.5)


def label_key(text):
    import unicodedata
    return ' '.join(unicodedata.normalize('NFC', text).split()).rstrip('!！。…').strip()


def scene_delta(a, b):
    # Discount one localized banner only when the rest of the page is stable.
    import numpy as np
    diff = ImageChops.difference(a.resize((160,90)), b.resize((160,90)))
    tiles = np.asarray(diff).reshape(9,10,16,10,3).mean(axis=(1,3,4))
    mean = float(tiles.mean())
    if mean <= 6:
        return mean
    for axis in (0,1):
        bands = np.moveaxis(tiles, axis, 0)
        width = len(bands)//4
        for i in range(len(bands)-width+1):
            rest = np.concatenate((bands[:i], bands[i+width:]))
            if rest.mean() <= 3 and rest.max() <= 18:
                return min(mean, 12.)
    return mean

def validate_target(before, image, item, ocr):
    box = item['box']
    x,y,r,b = box
    w,h = r-x,b-y
    if min(w,h) < 2:
        return None, 'invalid_box'
    scene = scene_delta(before, image)
    if scene > 24:
        return None, 'scene_change'
    def around(pad):
        return max(0,x-pad), max(0,y-pad), min(image.width,r+pad), min(image.height,b+pad)
    area = around(48)
    old,new = before.crop(box),image.crop(box)
    delta = difference(old,new)
    context = difference(before.crop(area),image.crop(area))
    if context > 30 or (context > 12 and structure(before.crop(area),image.crop(area)) < .56):
        return None, 'context_change'
    if delta <= 10 and scene <= 6 and context <= 12:
        return box, 'stable'
    score = structure(old,new)
    if score >= .90 and delta <= 24 and scene <= 16:
        return box, 'structure'
    if item['label'] == '图标' or delta > 48:
        return None, 'target_change'
    matches = []
    for block in ocr(image.crop(area)):
        if not label_key(item['label']) or label_key(block['text']) != label_key(item['label']) or block['confidence'] < .8:
            continue
        rect = block['boundingBox']
        u,v = rect['x']+area[0],rect['y']+area[1]
        candidate = (u,v,u+rect['width'],v+rect['height'])
        if max(abs(i-j) for i,j in zip(candidate,box)) <= min(10,max(3,h//3)) and x <= (u+candidate[2])//2 < r and y <= (v+candidate[3])//2 < b:
            matches.append(candidate)
    return (matches[0], 'ocr') if len(matches)==1 else (None, 'ocr_mismatch')

def handle(a, capture, ocr, encode, target, post, gdi=None):
    global _pending
    import win32gui as gui
    import win32process
    old, _pending = _pending, None
    hwnd = int(a['hwnd'])
    bg = a.get('background') is True
    def identity():
        if not hwnd or not gui.IsWindowVisible(hwnd) or gui.IsIconic(hwnd) or not gui.IsWindowEnabled(hwnd):
            raise ValueError('窗口不可操作或最小化')
        if not bg and gui.GetForegroundWindow() != hwnd:
            raise ValueError('目标窗口不在前台')
        return (hwnd, win32process.GetWindowThreadProcessId(hwnd), gui.GetWindowRect(hwnd), bg)
    window = identity()
    if bg:
        from .diff import is_blank
        x0,y0,x1,y1 = window[2]
        rect = dict(x=x0,y=y0,width=x1-x0,height=y1-y0)
        image = gdi(hwnd, strict=True)
        if is_blank(image):
            raise ValueError('后台截图空白')
    else:
        image, _, rect, _ = capture({'hwnd': hwnd})
    image = image.convert('RGB')
    if identity() != window or image.size != (rect['width'],rect['height']):
        raise ValueError('窗口几何发生变化或截图比例不匹配')
    stamp = [hwnd, window[1][1], *window[2]]
    if 'token' in a:
        if not old or old[0] != a['token'] or old[1] != window or old[2] != rect:
            raise ValueError('expired frame')
        _, _, _, before, items = old
        box, check = validate_target(before, image, items[a['key']], ocr)
        if box is None:
            return {'clicked': False, 'check': check}
        if check == 'ocr':
            fresh = gdi(hwnd, strict=True) if bg else capture({'hwnd': hwnd})[0]
            fresh = fresh.convert('RGB')
            if (fresh.size != image.size or difference(image.crop(box), fresh.crop(box)) > 10
                    or scene_delta(image, fresh) > 12 or scene_delta(before, fresh) > 24):
                return {'clicked': False, 'check': 'changed_during_ocr'}
        l,t,r,b = box
        x,y = rect['x']+(l+r)//2, rect['y']+(t+b)//2
        import win32con
        def hit():
            if not bg:
                return gui.WindowFromPoint((x,y))
            current = hwnd
            for _ in range(16):
                pt = gui.ScreenToClient(current, (x,y))
                sub = gui.ChildWindowFromPointEx(current, pt, 3)
                if not sub or sub == current:
                    return current
                current = sub
            raise ValueError('子窗口层级异常')
        child = hit()
        if not child or gui.GetAncestor(child, win32con.GA_ROOT) != hwnd:
            raise ValueError('点击位置被其他窗口遮挡')
        for handle_id in (hwnd, child):
            if not gui.PtInRect(gui.GetClientRect(handle_id), gui.ScreenToClient(handle_id, (x,y))):
                raise ValueError('非客户区')
        if identity()!=window or hit()!=child or time.time()*1000 >= a['deadline']:
            raise ValueError('窗口变化或超时')
        if a.get('background') is True:
            post(child, *gui.ScreenToClient(child, (x,y)))
        else:
            import pyautogui
            pyautogui.click(x, y, button='left', clicks=1)
        return {'clicked': True, 'check': check}
    try:
        boxes, provider = icons.detect(image)
    except Exception as exc:
        boxes, provider = [], 'error:'+type(exc).__name__
    view, items = render(image, ocr(image), boxes, a['resolution'])
    token = secrets.token_hex(16)
    _pending = (token, window, rect.copy(), image, items)
    return dict(token=token, window=stamp, items=items, provider=provider, size=view.size,
                thumb=list(image.resize((32,18)).convert('L').getdata()),
                jpeg=encode(view,fmt='JPEG',quality=85).split(',',1)[1])
