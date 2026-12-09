#!/usr/bin/env python3
"""acc-winrec-A1.py <輸出.webm> <停止旗標檔> <視窗 WM_CLASS 片段>...
錄下 DISPLAY 上符合的瀏覽器頂層視窗（含網址列；每 0.2 秒一格，只錄該視窗、不錄桌面其他部分），
畫面固定 1440×1000（視窗置左上、其餘補灰）。旗標檔出現時結束。
控制檔 <停止旗標檔>.ctl：內容 freeze＝停在上一格；內容為圖檔路徑＝改放那張圖（例如版本頁只放裁切後的上半部，不錄到命令列與暫存路徑）；沒有控制檔＝照常錄視窗。
第一次找到視窗之前不輸出畫面。用 Playwright 附的 ffmpeg 編成 VP8 webm。"""
import os, re, subprocess, sys, time, glob
import gi
gi.require_version('Gdk', '3.0'); gi.require_version('GdkX11', '3.0'); gi.require_version('GdkPixbuf', '2.0')
from gi.repository import Gdk, GdkX11, GdkPixbuf

out, stop, wants = sys.argv[1], sys.argv[2], sys.argv[3:]
W, H, FPS = 1440, 1000, 5
ff = sorted(glob.glob(os.path.expanduser('~/.cache/ms-playwright/ffmpeg-*/ffmpeg-linux')))[-1]
proc = subprocess.Popen([ff, '-y', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', str(FPS), '-i', 'pipe:0',
                         '-c:v', 'libvpx', '-b:v', '2M', '-pix_fmt', 'yuv420p', out], stdin=subprocess.PIPE)
disp = GdkX11.X11Display.get_default()

def find():
    tree = subprocess.run(['xwininfo', '-root', '-tree'], capture_output=True, text=True).stdout
    best = None
    for l in tree.splitlines():
        if not any(w in l for w in wants):
            continue
        m = re.match(r'\s*(0x[0-9a-f]+) .*?(\d+)x(\d+)\+', l)
        if m and int(m.group(2)) > 200 and int(m.group(3)) > 200:
            a = int(m.group(2)) * int(m.group(3))
            if not best or a > best[1]:
                best = (int(m.group(1), 16), a)
    return best[0] if best else None

blank = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, True, 8, W, H); blank.fill(0x3c4043ff)
last, wid, frames = blank, None, 0
ctl = stop + '.ctl'
stills = {}
while not os.path.exists(stop) and not find():
    time.sleep(0.2)
t0 = time.time()
while not os.path.exists(stop):
    mode = open(ctl).read().strip() if os.path.exists(ctl) else ''
    if mode and mode != 'freeze':
        if mode not in stills:
            im = GdkPixbuf.Pixbuf.new_from_file(mode)
            canvas = blank.copy()
            im.copy_area(0, 0, min(im.get_width(), W), min(im.get_height(), H), canvas, 0, 0) if not im.get_has_alpha() else im.add_alpha(False, 0, 0, 0).copy_area(0, 0, min(im.get_width(), W), min(im.get_height(), H), canvas, 0, 0)
            stills[mode] = canvas
        last = stills[mode]
    if mode:
        ok, buf = last.composite_color_simple(W, H, GdkPixbuf.InterpType.NEAREST, 255, 8, 0x3c4043, 0x3c4043).save_to_bufferv('jpeg', ['quality'], ['85'])
        proc.stdin.write(buf); frames += 1
        time.sleep(max(0, t0 + frames / FPS - time.time()))
        continue
    try:
        if wid is None or frames % 10 == 0:
            wid = find()
        if wid:
            disp.error_trap_push()
            win = GdkX11.X11Window.foreign_new_for_display(disp, wid)
            ext = subprocess.run(['xprop', '-id', hex(wid), '_GTK_FRAME_EXTENTS'], capture_output=True, text=True).stdout if frames % 10 == 0 or not hasattr(sys, '_ext') else sys._ext
            sys._ext = ext
            m = re.search(r'=\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)', ext)
            l, r, t, b = (int(x) for x in m.groups()) if m else (0, 0, 0, 0)
            ww, hh = win.get_width() - l - r, win.get_height() - t - b
            pb = Gdk.pixbuf_get_from_window(win, l, t, ww, hh)
            if pb:
                canvas = blank.copy()
                pb.copy_area(0, 0, min(ww, W), min(hh, H), canvas, 0, 0)
                last = canvas
            if disp.error_trap_pop():
                wid = None
    except Exception:
        wid = None
    ok, buf = last.composite_color_simple(W, H, GdkPixbuf.InterpType.NEAREST, 255, 8, 0x3c4043, 0x3c4043).save_to_bufferv('jpeg', ['quality'], ['85']) if last.get_has_alpha() else last.save_to_bufferv('jpeg', ['quality'], ['85'])
    proc.stdin.write(buf)
    frames += 1
    nxt = t0 + frames / FPS
    time.sleep(max(0, nxt - time.time()))
proc.stdin.close(); proc.wait()
print(f'{out} {frames} 格 {frames / FPS:.1f} 秒')
