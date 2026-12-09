#!/usr/bin/env python3
"""acc-grabwin-C.py <WM_CLASS 或標題片段> <輸出.png>：在 DISPLAY 上找符合的頂層視窗，只擷取該視窗（含瀏覽器網址列），不擷取桌面其他部分。"""
import sys
import gi
gi.require_version('Gdk', '3.0'); gi.require_version('GdkX11', '3.0')
from gi.repository import Gdk, GdkX11
import subprocess, re
want, out = sys.argv[1], sys.argv[2]
tree = subprocess.run(['xwininfo', '-root', '-tree'], capture_output=True, text=True).stdout
cands = [l for l in tree.splitlines() if want in l]
best = None
for l in cands:
    m = re.match(r'\s*(0x[0-9a-f]+) .*?(\d+)x(\d+)\+', l)
    if m:
        w, h = int(m.group(2)), int(m.group(3))
        if not best or w * h > best[1]: best = (int(m.group(1), 16), w * h)
if not best:
    sys.exit(f'找不到視窗：{want}')
disp = GdkX11.X11Display.get_default()
win = GdkX11.X11Window.foreign_new_for_display(disp, best[0])
w, h = win.get_width(), win.get_height()
# 去掉視窗外圍的陰影區（_GTK_FRAME_EXTENTS：左、右、上、下）
ext = subprocess.run(['xprop', '-id', hex(best[0]), '_GTK_FRAME_EXTENTS'], capture_output=True, text=True).stdout
m = re.search(r'=\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)', ext)
l, r, t_, b = (int(x) for x in m.groups()) if m else (0, 0, 0, 0)
pb = Gdk.pixbuf_get_from_window(win, l, t_, w - l - r, h - t_ - b)
w, h = w - l - r, h - t_ - b
pb.savev(out, 'png', [], [])
print(f'{out} {w}x{h}')
