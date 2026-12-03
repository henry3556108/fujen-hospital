#!/usr/bin/env python3
"""組 A：把兩個帳號同一時刻的瀏覽器畫面並排成一張圖，上方加時間列。
用法：acc-sbs-A.py <左圖> <左標題> <右圖> <右標題> <時間字串> <輸出 PNG> [輸出 JPG]"""
import sys
from PIL import Image, ImageDraw, ImageFont

left, ltitle, right, rtitle, clock, out_png = sys.argv[1:7]
out_jpg = sys.argv[7] if len(sys.argv) > 7 else None
FONT = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
a, b = Image.open(left).convert('RGB'), Image.open(right).convert('RGB')
gap, head, bar = 24, 70, 44
W = a.width + b.width + gap
H = head + bar + max(a.height, b.height)
img = Image.new('RGB', (W, H), (30, 41, 59))
d = ImageDraw.Draw(img)
f1 = ImageFont.truetype(FONT, 34, index=3)  # TC
f2 = ImageFont.truetype(FONT, 26, index=3)
d.text((24, 14), f'系統時間（Asia/Taipei）：{clock}', font=f1, fill=(255, 255, 255))
d.rectangle([0, head, a.width, head + bar], fill=(226, 232, 240))
d.rectangle([a.width + gap, head, W, head + bar], fill=(226, 232, 240))
d.text((16, head + 6), ltitle, font=f2, fill=(15, 23, 42))
d.text((a.width + gap + 16, head + 6), rtitle, font=f2, fill=(15, 23, 42))
img.paste(a, (0, head + bar))
img.paste(b, (a.width + gap, head + bar))
img.save(out_png)
if out_jpg:
    img.save(out_jpg, quality=80)
print(out_png)
