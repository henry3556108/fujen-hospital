import { expect, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { maskNewToken, pageFetch } from './acc-common-B';
import { fillStep } from './acc-common-B2';
import { selectStep } from './acc-common-BR3';
import type { Scenario } from './kit';

// 招標逐點素材 第四輪 B 組（七、八）共用。

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * 把清單的某一列捲到畫面最上方（上方的其他列捲出畫面）。列在頁尾附近時頁面捲不上去，先在頁面最下方暫時補空白（不改任何內容），
 * 之後 step 的 scrollIntoViewIfNeeded 不會再移動。回傳還原函式（移除補的空白）。
 */
export async function rowToTop(row: Locator, offset = 70) {
  await row.first().evaluate((el, off) => {
    document.body.style.setProperty('padding-bottom', '100vh');
    el.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -off);
  }, offset);
  await row.page().waitForTimeout(300);
  const page = row.page();
  return async () => {
    await page.evaluate(() => document.body.style.removeProperty('padding-bottom')).catch(() => undefined);
  };
}

/**
 * 鏡頭前：（who）按左側「模型部署與推論服務」→ 點模型。清單上把該模型列捲到最上方再點。
 * name 是「模型名稱」（例如 ZZ素材_影像分類-run36）；已部署的模型清單顯示部署名稱，字幕照畫面寫。
 */
export async function openModelR4(s: Scenario, name: string, o: { who?: string; detail?: string } = {}) {
  const p = s.page;
  await s.step(`${o.who ? (o.who.endsWith('，') ? o.who : `${o.who} `) : ''}按左側選單的「${SIDE.models}」`, sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible();
  const row = models.locator('tbody tr').filter({ hasText: name }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  const undo = await rowToTop(row);
  const link = row.getByRole('link').first();
  const shown = flat(await link.innerText()).replace(/（模型名稱：.*$/, '').trim();
  console.log(`[${s.opts.id}] 模型列：${flat(await row.innerText())}`);
  await s.step(shown === name ? `點模型「${name}」` : `點模型「${shown}」（${name}）`, link, 'click', o.detail ? { detail: o.detail } : undefined);
  await expect(p).toHaveURL(/\/models\/\d+/);
  await undo();
  return Number(/\/models\/(\d+)/.exec(p.url())![1]);
}

/**
 * 鏡頭前：右上角帳號 →「API 存取權杖」→「申請新權杖」填名稱、有效期限 1 天、權限範圍選「服務呼叫」→「產生權杖」。
 * 完整權杖在瀏覽器收到前就換成遮蔽字樣（錄影與截圖都看不到原文），原文只留在記憶體回傳。
 * 鏡頭外先刪掉同名舊權杖。回傳 { raw, id, code }（code＝「我的權杖」列表的代號）。
 */
export async function webToken(s: Scenario, user: string, name: string, o: { detailScope?: string; who?: string } = {}) {
  const p = s.page;
  const mine = await pageFetch(p, 'GET', '/api/me/api-tokens');
  for (const tk of (mine.body?.tokens ?? []) as { id: number; name: string }[]) {
    if (tk.name === name) console.log(`[${s.opts.id}] 刪除舊權杖 ${tk.name}：HTTP ${(await pageFetch(p, 'DELETE', `/api/api-tokens/${tk.id}`)).status}`);
  }
  const tokenOf = await maskNewToken(p);
  await s.step(`${o.who ?? `${user} `}按右上角的帳號`, p.getByRole('button', { name: new RegExp(user) }).first(), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  const form = p.getByRole('form', { name: '申請新權杖' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await fillStep(s, `「名稱」輸入 ${name}`, form.getByLabel('名稱（必填）'), name);
  await selectStep(s, '「有效期限」選 1 天', form.getByLabel('有效期限'), '1');
  const radio = form.getByRole('radio', { name: /服務呼叫/ });
  if (!(await radio.isChecked())) await radio.check();
  await s.step('「權限範圍」選「服務呼叫」', form.getByRole('group', { name: '權限範圍' }), undefined, {
    detail: o.detailScope ?? '「服務呼叫」權杖不綁專案，只能呼叫已授權給這個帳號的模型推論與 LLM 內部服務；沒有加入任何專案的帳號只有這個選項。',
  });
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const notice = p.getByRole('region', { name: '新權杖', exact: true });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  const got = tokenOf();
  expect(got.raw?.length ?? 0).toBeGreaterThan(20);
  const block = notice.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await s.step('按「你的權杖」的「複製」（截圖已遮蔽權杖）', block.getByRole('button', { name: '複製' }), 'click', {
    detail: '完整權杖只顯示這一次，複製後交給呼叫程式（下方以環境變數 TOKEN 表示）；手冊截圖與錄影中的權杖已遮蔽。',
  });
  await s.step('按「我已複製，關閉」', notice.getByRole('button', { name: '我已複製，關閉' }), 'click');
  await p.unroute('**/api/me/api-tokens');
  const row = p.getByRole('table', { name: '我的權杖' }).getByRole('row').filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 30_000 });
  const code = flat(await row.locator('code').first().innerText().catch(() => ''));
  console.log(`[${s.opts.id}] 我的權杖：${flat(await row.innerText())}`);
  await s.step('「我的權杖」列出這張權杖（只顯示代號）', row, undefined, {
    detail: `列表只顯示代號 ${code}（前綴加 4 碼），不再顯示完整權杖；也看得到範圍、到期日與最後使用時間。`,
  });
  return { raw: got.raw!, id: got.id!, code };
}

/** 鏡頭外：刪除權杖 */
export async function dropToken(p: Page, id: number) {
  const r = await pageFetch(p, 'DELETE', `/api/api-tokens/${id}`);
  console.log(`刪除權杖 ${id}：HTTP ${r.status}`);
}
