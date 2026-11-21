"""產生 Ultra 圖文選單的圖（2500×1686），風格沿用原本的通用／學員／教練三張：灰大理石底、橘黑線條圖示、粗體手寫字。

原圖的圖示從 ULTRA 資料夾裡的舊圖摳出來（只取線條，不帶舊底色），InBody 與聯絡我們兩個圖示是新畫的。
需要 pillow、numpy、scipy。用法：python make_richmenu_images.py <ULTRA 資料夾> <輸出資料夾>
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 2500, 1686
BLACK = (12, 12, 12)
ORANGE = (245, 130, 30)
FONT = '/System/Library/Fonts/MarkerFelt.ttc'

src_dir = Path(sys.argv[1])
out_dir = Path(sys.argv[2])
out_dir.mkdir(parents=True, exist_ok=True)


def lum_sum(a):
    return a[..., 0].astype(int) + a[..., 1] + a[..., 2]


def icon_from(file, col):
    """從舊圖第一排的某一格摳出線條圖示，回傳 RGBA（背景透明）"""
    a = np.array(Image.open(src_dir / file).convert('RGB')).astype(int)
    x0, x1 = round(col * W / 3), round((col + 1) * W / 3)
    a = a[105:640, x0:x1]
    s = lum_sum(a)
    dark = np.clip((480 - s) / 330, 0, 1)
    sat = np.clip(((a[..., 0] - a[..., 2]) / 255 - 0.15) / 0.45, 0, 1)
    out = np.zeros(a.shape[:2] + (4,), dtype=np.uint8)
    alpha = np.maximum(dark, sat)
    color = np.where(sat[..., None] > dark[..., None], np.array(ORANGE), np.array(BLACK))
    out[..., :3] = color
    out[..., 3] = (alpha * 255).astype(np.uint8)
    return Image.fromarray(out, 'RGBA')


def drawn(kind):
    """新畫的圖示（4 倍超取樣再縮小）"""
    k = 4
    w, h = 833, 535
    img = Image.new('RGBA', (w * k, h * k), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    st = 22 * k
    cx = w * k // 2

    def rr(box, r, color=BLACK, width=st, fill=None):
        d.rounded_rectangle([v * k for v in box], r * k, outline=color, width=width, fill=fill)

    if kind == 'inbody':
        # 體重計：方形機身、上方一個儀表圓弧加指針，下方兩個腳踏位
        rr((215, 40, 618, 470), 60)
        d.arc([v * k for v in (270, 100, 563, 393)], 200, 340, fill=BLACK, width=st)
        d.line([cx, 280 * k, cx + 62 * k, 190 * k], fill=ORANGE, width=26 * k)
        d.ellipse([(cx - 24 * k), 256 * k, (cx + 24 * k), 304 * k], fill=BLACK)
        for fx in (300, 480):
            d.rounded_rectangle([fx * k, 385 * k, (fx + 53) * k, 430 * k], 14 * k, fill=ORANGE)
    elif kind == 'contact':
        # 對話框：黑色外框、裡面三顆橘點，左下有小尾巴
        rr((130, 50, 703, 395), 80)
        d.polygon([(250 * k, 385 * k), (240 * k, 490 * k), (350 * k, 392 * k)], fill=BLACK)
        for dx in (-120, 0, 120):
            x = 416 + dx
            d.ellipse([(x - 36) * k, (222 - 36) * k, (x + 36) * k, (222 + 36) * k], fill=ORANGE)
    elif kind == 'ticket':
        # 票券：左右兩側有半圓缺口的長方形，中間一條橘色虛線，右側一顆橘色圓點
        x0, y0, x1, y1 = 110, 110, 723, 425
        d.rounded_rectangle([x0 * k, y0 * k, x1 * k, y1 * k], 40 * k, outline=BLACK, width=st)
        mid = (y0 + y1) // 2
        for side_x in (x0, x1):  # 缺口：用透明蓋掉，再補上黑色半圓邊
            d.ellipse([(side_x - 46) * k, (mid - 46) * k, (side_x + 46) * k, (mid + 46) * k], fill=(0, 0, 0, 0), outline=None)
        d.arc([(x0 - 46) * k, (mid - 46) * k, (x0 + 46) * k, (mid + 46) * k], 270, 90, fill=BLACK, width=st)
        d.arc([(x1 - 46) * k, (mid - 46) * k, (x1 + 46) * k, (mid + 46) * k], 90, 270, fill=BLACK, width=st)
        for y in range(y0 + 45, y1 - 30, 52):
            d.rounded_rectangle([540 * k, y * k, 562 * k, (y + 28) * k], 8 * k, fill=ORANGE)
        for ly, lx1 in ((205, 400), (265, 340), (325, 380)):
            d.line([190 * k, ly * k, lx1 * k, ly * k], fill=BLACK, width=int(st * 0.55))
    elif kind == 'checkin':
        # 簽到清單：板夾加三行「勾＋線」，第一個勾是橘色
        rr((190, 60, 643, 490), 46)
        d.rounded_rectangle([cx - 90 * k, 30 * k, cx + 90 * k, 100 * k], 24 * k, fill=BLACK)
        for i, y in enumerate((190, 290, 390)):
            col = ORANGE if i == 0 else BLACK
            d.line([(262 * k, (y + 4) * k), (290 * k, (y + 34) * k), (336 * k, (y - 28) * k)], fill=col, width=int(st * 0.75), joint='curve')
            d.line([385 * k, (y + 4) * k, 585 * k, (y + 4) * k], fill=BLACK, width=int(st * 0.55))
    elif kind == 'schedule':
        # 排班月曆：黑色外框＋上方兩個掛環，格子裡幾個黑點、一個橘色圓圈標出今天的班
        rr((150, 70, 683, 480), 46)
        d.line([150 * k, 190 * k, 683 * k, 190 * k], fill=BLACK, width=st)
        for rx in (270, 563):
            d.rounded_rectangle([(rx - 14) * k, 25 * k, (rx + 14) * k, 115 * k], 14 * k, fill=BLACK)
        for r_i, y in enumerate((255, 345, 430)):
            for c_i, x in enumerate((245, 340, 435, 530)):
                if r_i == 1 and c_i == 2:
                    d.ellipse([(x - 38) * k, (y - 38) * k, (x + 38) * k, (y + 38) * k], fill=ORANGE)
                else:
                    d.ellipse([(x - 17) * k, (y - 17) * k, (x + 17) * k, (y + 17) * k], fill=BLACK)
    return img.resize((w, h), Image.LANCZOS)


ICONS = {
    'bind': lambda: icon_from('通用.jpg', 0),
    'website': lambda: icon_from('通用.jpg', 1),
    'booking': lambda: icon_from('通用.jpg', 2),
    'contracts': lambda: icon_from('學員.jpg', 0),
    'records': lambda: icon_from('學員.jpg', 2),
    'record': lambda: icon_from('教練.jpg', 0),
    'my_bookings': lambda: icon_from('教練.jpg', 2),
    'card': lambda: icon_from('通用.jpg', 0),
    'inbody': lambda: drawn('inbody'),
    'contact': lambda: drawn('contact'),
    'ticket': lambda: drawn('ticket'),
    'checkin': lambda: drawn('checkin'),
    'schedule': lambda: drawn('schedule'),
}

LABELS = {
    'bind': 'MEMBER', 'website': 'WEBSITE', 'booking': 'BOOKING', 'contracts': 'CONTRACT', 'records': 'CONTENT',
    'record': 'RECORD', 'my_bookings': 'MY BOOKING', 'card': 'MEMBER CARD', 'inbody': 'INBODY', 'contact': 'CONTACT',
    'ticket': 'TICKET', 'checkin': 'CHECK-IN', 'schedule': 'SCHEDULE',
}

# 版型：(欄數, 列數)；每個身分是一個版型加上由左到右、由上到下的格子內容
MENUS = {
    'default': ((2, 2), ['bind', 'booking', 'website', 'contact']),
    'student': ((3, 2), ['card', 'contracts', 'booking', 'my_bookings', 'inbody', 'contact']),
    'membership': ((3, 2), ['card', 'booking', 'my_bookings', 'inbody', 'website', 'contact']),
    'coach': ((2, 2), ['checkin', 'my_bookings', 'schedule', 'booking']),
    'venue_coach': ((2, 1), ['booking', 'my_bookings']),
    'venue_student': ((3, 1), ['card', 'ticket', 'contact']),
}
# 只重做這幾張（沒列到的沿用原圖）；用法加第三個參數可指定，例如 student,coach
ONLY = set(sys.argv[3].split(',')) if len(sys.argv) > 3 else set(MENUS)


def label_layer(text, color, scale, max_width=None):
    size = 120 * scale
    while True:
        font = ImageFont.truetype(FONT, int(size), index=1)
        box = font.getbbox(text)
        # 字太寬就縮小（含斜體的位移與左右留白），免得超出格子貼到邊
        if max_width is None or (box[2] - box[0]) + 60 + (box[3] - box[1]) * 0.22 <= max_width or size < 40:
            break
        size *= 0.95
    scale = size / 120
    pad = 30
    tw, th = box[2] - box[0] + pad * 2, box[3] - box[1] + pad * 2
    layer = Image.new('RGBA', (tw, th), (0, 0, 0, 0))
    ImageDraw.Draw(layer).text((pad - box[0], pad - box[1]), text, font=font, fill=color + (255,), stroke_width=int(3 * scale), stroke_fill=color + (255,))
    shear = 0.22  # 原圖是斜體字
    return layer.transform((tw + int(th * shear), th), Image.AFFINE, (1, shear, -th * shear, 0, 1, 0), Image.BICUBIC)


def background():
    bg = Image.open(src_dir / '大理石.png').convert('RGB').resize((W, H), Image.LANCZOS)
    return bg.filter(ImageFilter.GaussianBlur(0.6))


for identity, ((cols, rows), cells) in MENUS.items():
    if identity not in ONLY:
        continue
    canvas = background().convert('RGBA')
    cw, ch = W / cols, H / rows
    scale = min(cw / 833, ch / 760) * (0.92 if cols * rows <= 2 else 1.0)
    for i, key in enumerate(cells):
        c, r = i % cols, i // cols
        icon = ICONS[key]()
        unit_w, unit_h = int(icon.width * scale), int(760 * scale)
        icon = icon.resize((int(icon.width * scale), int(icon.height * scale)), Image.LANCZOS)
        ox = int(c * cw + (cw - unit_w) / 2)
        oy = int(r * ch + (ch - unit_h) / 2)
        canvas.alpha_composite(icon, (ox, oy))
        color = BLACK if (c + r) % 2 == 0 else ORANGE
        lab = label_layer(LABELS[key], color, scale, max_width=cw * 0.92)
        canvas.alpha_composite(lab, (int(c * cw + (cw - lab.width) / 2), oy + int(icon.height + 40 * scale)))
    out = out_dir / f'{identity}.jpg'
    canvas.convert('RGB').save(out, quality=90)
    print(out, out.stat().st_size // 1024, 'KB')
