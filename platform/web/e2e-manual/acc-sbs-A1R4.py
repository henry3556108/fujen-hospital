#!/usr/bin/env python3
"""A1 第四輪：把多個帳號同一時刻的瀏覽器畫面排成一張圖（2 欄），上方加時間列。
用法：acc-sbs-A1R4.py <時間字串> <輸出 PNG> <輸出 JPG> <圖1> <標題1> [<圖2> <標題2> ...]"""
import sys
from PIL import Image, ImageDraw, ImageFont

clock, out_png, out_jpg = sys.argv[1:4]
pairs = list(zip(sys.argv[4::2], sys.argv[5::2]))
FONT = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
imgs = [(Image.open(f).convert('RGB'), t) for f, t in pairs]
cw, ch = imgs[0][0].size
gap, head, bar, cols = 24, 70, 44, 2
rows = (len(imgs) + cols - 1) // cols
W = cols * cw + (cols - 1) * gap
H = head + rows * (bar + ch) + (rows - 1) * gap
img = Image.new('RGB', (W, H), (30, 41, 59))
d = ImageDraw.Draw(img)
f1 = ImageFont.truetype(FONT, 40, index=3)
f2 = ImageFont.truetype(FONT, 30, index=3)
d.text((24, 12), f'系統時間（Asia/Taipei）：{clock}', font=f1, fill=(255, 255, 255))
for k, (im, title) in enumerate(imgs):
    r, c = divmod(k, cols)
    x = c * (cw + gap)
    y = head + r * (bar + ch + gap)
    d.rectangle([x, y, x + cw, y + bar], fill=(226, 232, 240))
    d.text((x + 16, y + 4), title, font=f2, fill=(15, 23, 42))
    img.paste(im, (x, y + bar))
img.save(out_png)
img.save(out_jpg, quality=80)
print(out_png)
