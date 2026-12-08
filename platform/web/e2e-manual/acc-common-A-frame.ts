import type { Page } from '@playwright/test';
import type { Scenario } from './kit';

// 組 A：無頭瀏覽器截圖沒有網址列。這裡把「目前分頁的實際畫面」放進一個瀏覽器外框（分頁標題＋網址列），
// 網址列文字就是該分頁當下的實際網址（page.url()），畫面是同一刻的截圖；外框本身是合成的。
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TOP = 86; // 外框高度（分頁列 38＋網址列 48）

/** 開一個外框分頁，內容是 src 分頁當下的截圖與網址；回傳外框分頁（用完要關） */
export async function framePage(src: Page, o: { url?: string; title?: string } = {}): Promise<Page> {
  const url = o.url ?? src.url();
  const title = o.title ?? (await src.title());
  const vp = src.viewportSize() ?? { width: 1440, height: 900 };
  const ids = ['__kit_cursor', '__kit_caption', '__kit_role', '__kit_term'];
  await src.evaluate((l) => l.forEach((id) => document.getElementById(id)?.style.setProperty('visibility', 'hidden')), ids).catch(() => undefined);
  const png = (await src.screenshot({ type: 'png', clip: { x: 0, y: 0, width: vp.width, height: vp.height - TOP } })).toString('base64');
  await src.evaluate((l) => l.forEach((id) => document.getElementById(id)?.style.removeProperty('visibility')), ids).catch(() => undefined);
  const u = new URL(url);
  const host = `${u.protocol}//${u.host}`;
  const rest = url.slice(host.length);
  const fp = await src.context().newPage();
  await fp.setViewportSize(vp);
  await fp.setContent(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    html,body{margin:0;background:#dee1e6;font-family:"Noto Sans CJK TC","Noto Sans TC",sans-serif;overflow:hidden}
    .tabs{height:38px;display:flex;align-items:flex-end;padding-left:10px}
    .tab{height:32px;width:260px;background:#fff;border-radius:8px 8px 0 0;display:flex;align-items:center;padding:0 12px;font-size:13px;color:#202124;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .bar{height:48px;background:#fff;display:flex;align-items:center;gap:14px;padding:0 14px;border-bottom:1px solid #c7c9cc}
    .nav{color:#5f6368;font-size:18px;width:20px;text-align:center}
    .url{flex:1;height:34px;border-radius:17px;background:#f1f3f4;display:flex;align-items:center;padding:0 16px;font-size:15px;color:#202124}
    .lock{margin-right:10px;color:#5f6368;font-size:13px}
    .host{color:#202124}.rest{color:#5f6368}
    img{display:block}
  </style></head><body>
  <div class="tabs"><div class="tab">${esc(title)}</div></div>
  <div class="bar"><span class="nav">&#8592;</span><span class="nav">&#8594;</span><span class="nav">&#8635;</span>
    <div class="url" id="url" aria-label="網址列">${u.protocol === 'https:' ? '<span class="lock">&#128274;</span>' : ''}<span class="host">${esc(host)}</span><span class="rest">${esc(rest)}</span></div></div>
  <img alt="畫面" src="data:image/png;base64,${png}"></body></html>`);
  return fp;
}

/** 在外框分頁上執行 fn（s.note／s.step 會截外框分頁），之後換回原分頁並關掉外框分頁 */
export async function withFrame(s: Scenario, fn: (fp: Page) => Promise<unknown>, o: { url?: string; title?: string } = {}) {
  const src = s.page;
  const fp = await framePage(src, o);
  (s as unknown as { page: Page }).page = fp;
  try {
    await fn(fp);
  } finally {
    (s as unknown as { page: Page }).page = src;
    await fp.close();
  }
}

/** 遮蔽畫面上的 session 識別碼（「session:xxxx」的 xxxx 改成不透明色塊）；持續生效直到換頁 */
export async function maskSessions(p: Page) {
  await p.evaluate(() => {
    const w = window as unknown as { __maskSess?: number };
    if (w.__maskSess) return;
    const run = () => {
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const hits: Text[] = [];
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const t = n as Text;
        if (/session[:：=]\s*[A-Za-z0-9_\-]{6,}/.test(t.data) && !t.parentElement?.closest('.__mask_sess')) hits.push(t);
      }
      for (const t of hits) {
        const span = document.createElement('span');
        span.className = '__mask_sess';
        span.innerHTML = t.data.replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/(session[:：=]\s*)([A-Za-z0-9_\-]{6,})/g, '$1<span style="background:#3c4043;color:transparent;border-radius:2px;user-select:none">$2</span>');
        t.replaceWith(span);
      }
    };
    run();
    w.__maskSess = window.setInterval(run, 150);
  });
}
