import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import type { Scenario } from './kit';

// 第二輪重拍 C 組（九、十、十一）共用小工具。Token、密碼只在記憶體，畫面與檔案一律遮住。

const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * 終端機畫面：把「實際執行過」的指令與輸出排成終端機視窗後截圖（輸出不改寫，只遮住機密）。
 * 截圖後回到 back（網址）。
 */
export async function termShot(
  s: Scenario,
  caption: string,
  blocks: { cmd: string; out: string }[],
  o: { detail?: string; back?: string; cwd?: string } = {},
) {
  const p = s.page;
  const prompt = `<span class="u">manager@maies</span>:<span class="d">${esc(o.cwd ?? '~')}</span>$ `;
  const body = blocks.map((b) => `${prompt}<span class="c">${esc(b.cmd)}</span>\n${esc(b.out.replace(/\s+$/, ''))}`).join('\n');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>終端機</title><style>
    body{margin:0;background:#300a24;color:#eee;font:15px/1.5 'DejaVu Sans Mono','Noto Sans Mono CJK TC','Noto Sans CJK TC',monospace}
    .bar{background:#2c2c2c;color:#ddd;padding:7px 14px;font:14px 'Noto Sans CJK TC',sans-serif;display:flex;gap:8px;align-items:center}
    .bar i{width:12px;height:12px;border-radius:50%;background:#e95420;display:inline-block}.bar i+i{background:#888}.bar i+i+i{background:#888}
    .bar b{font-weight:normal;margin-left:10px}
    pre{margin:0;padding:12px 16px;white-space:pre-wrap;word-break:break-all;font:inherit}
    .u{color:#8ae234;font-weight:bold}.d{color:#729fcf;font-weight:bold}.c{color:#fff}
  </style></head><body><div class="bar"><i></i><i></i><i></i><b>終端機：manager@maies（平台主機 192.168.1.97）</b></div><pre>${body}\n${prompt}</pre></body></html>`;
  await p.setContent(html);
  await s.note(caption, { detail: o.detail });
  if (o.back) {
    await p.goto(o.back);
    await p.waitForLoadState('networkidle').catch(() => undefined);
  }
}

/** 在鏡頭外先填好，再指著欄位截圖（截圖看得到填入的內容） */
export async function filled(s: Scenario, caption: string, el: Locator, value: string, detail?: string) {
  await el.fill(value);
  await s.step(caption, el, undefined, { detail });
}

/** 在鏡頭外先選好，再指著下拉選單截圖 */
export async function chosen(s: Scenario, caption: string, el: Locator, option: string | { label: string }, detail?: string) {
  await el.selectOption(option);
  await s.step(caption, el, undefined, { detail });
}

/** 在欄位上方蓋一層同大小的不透明遮罩，顯示 shown（截圖用；不改欄位的值）。回傳移除函式 */
export async function maskField(p: Page, el: Locator, shown: string) {
  const handle = await el.elementHandle();
  await p.evaluate(
    ([node, text]) => {
      const e = node as HTMLElement;
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      const m = document.createElement('div');
      m.id = '__zz_mask';
      Object.assign(m.style, {
        position: 'absolute', left: `${r.left + window.scrollX}px`, top: `${r.top + window.scrollY}px`, width: `${r.width}px`, height: `${r.height}px`,
        background: cs.backgroundColor === 'rgba(0, 0, 0, 0)' ? '#fff' : cs.backgroundColor, border: cs.border, borderRadius: cs.borderRadius,
        boxSizing: 'border-box', padding: cs.padding, font: cs.font, color: cs.color, zIndex: '2147483000', display: 'flex', alignItems: 'center',
        overflow: 'hidden', whiteSpace: 'nowrap', pointerEvents: 'none',
      });
      m.textContent = text as string;
      document.body.appendChild(m);
    },
    [handle, shown] as const,
  );
  return () => p.evaluate(() => document.getElementById('__zz_mask')?.remove());
}

/** 執行本機程式（不經 shell），回傳 stdout＋stderr；失敗也回傳輸出 */
export function run(cmd: string, args: string[], o: { cwd?: string; input?: string } = {}) {
  try {
    return execFileSync(cmd, args, { cwd: o.cwd, input: o.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string };
    return `${x.stdout ?? ''}${x.stderr ?? ''}`;
  }
}

/** 片段後處理：拿掉 section 之後重複出現的「### 操作步驟」（用小標分段時） */
export function dropRepeatedStepHeads(file: string) {
  const t = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, t.replace(/\n### 操作步驟\n/g, '\n'));
}

/** 畫面上的內部字樣（例如「模組代碼：C-03。」）在截圖前拿掉；整個情境有效（換頁、重新整理後仍會處理） */
export async function hideInternalWords(ctx: import('@playwright/test').BrowserContext) {
  const script = () => {
    const strip = () => {
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (n.textContent && n.textContent.includes('模組代碼')) n.textContent = n.textContent.replace(/模組代碼：[A-Z]-\d+。?/g, '');
      }
    };
    const start = () => {
      strip();
      new MutationObserver(strip).observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
  };
  await ctx.addInitScript(script);
  for (const pg of ctx.pages()) await pg.evaluate(script).catch(() => undefined);
}
