import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { PROJECT, SMOKE, TEST_DIR, writeSubs, type Sub } from './demo-hcc-common';
import { flat } from './img-common';
import { startScenario } from './kit';

// 演示 09（影像部分）分享腫瘤分割模型並推論：pi01 部署分割模型（顯示名稱「肝腫瘤分割」、授權 md01）
// → md01「模型部署與推論服務」→ 上傳 SYN-42-1021 的 CT（腫瘤切面第 13～31 張，最大第 22 張）→ 自動圈出腫瘤。
// 臨床預測模型的部分（死亡風險）在 G2 的 demo-09 spec；字幕寫 demo-subs/09-seg.json。
// DEMO_SMOKE=1：只推論 1 張（第 22 張）。
export const SUBS: Sub[] = [
  { zh: '王醫師把模型分享給臨床的同事使用。', en: 'Dr. Wang shares the model with clinical colleagues.' },
  { zh: '新病人的 CT 上傳後，模型自動圈出腫瘤位置。', en: "For a new patient's CT, the model outlines the tumor automatically." },
];
writeSubs('09-seg', SUBS);

const TITLE = '肝腫瘤分割';
const RUN = process.env.DEMO_SEG_RUN || '';
const SLICES = (process.env.DEMO_INFER_SLICES || (SMOKE ? '22' : '18,22,26')).split(',').map((n) => `IM${n.padStart(4, '0')}.dcm`);
const FILES = SLICES.map((f) => path.join(TEST_DIR, 'SYN-42-1021', f)).filter((f) => fs.existsSync(f));

test('demo-09 影像：分享分割模型並推論', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = await startScenario(browser, { id: 'demo-09-seg', title: '分享腫瘤分割模型並推論', role: 'pi01', manual: '演示影片', project: PROJECT });
  const p = s.page;

  await s.step('按「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible({ timeout: 30_000 });
  console.log(`[demo-09s] 模型清單：${flat(await models.innerText()).slice(0, 500)}`);
  const row = (RUN ? models.locator('tbody tr', { hasText: RUN }) : models.locator('tbody tr', { hasText: /分割/ })).first();
  await s.step('點腫瘤分割模型', row.getByRole('link').first(), 'click');
  await s.step('點「模型部署」分頁', p.getByRole('link', { name: '模型部署', exact: true }).first(), 'click');
  const form = p.getByRole('form', { name: '部署並設定權限' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await s.step(`顯示名稱「${TITLE}」`, form.locator('#dep-title'), { fill: TITLE });
  const users = form.locator('#dep-users');
  await s.step('授權帳號 md01', users, { fill: 'md01' });
  await p.keyboard.press('Escape').catch(() => undefined); // 關掉帳號建議清單（Enter 會被建議清單吃掉，部署沒有送出）
  await s.step(SUBS[0].zh, form.getByRole('button', { name: '部署並設定權限' }), 'click');
  await expect(p.getByRole('table', { name: '已部署的模型' }).getByRole('row').filter({ hasText: TITLE }).first()).toBeVisible({ timeout: 60_000 });
  console.log(`[demo-09s] 部署後：${flat(await p.locator('main').innerText()).slice(0, 600)}`);

  await s.switchUser('md01', PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（醫師）按「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const m2 = p.getByRole('table', { name: '模型清單' });
  await expect(m2).toBeVisible({ timeout: 30_000 });
  const mine = m2.locator('tbody tr', { hasText: TITLE }).first();
  console.log(`[demo-09s] 醫師看到：${flat(await mine.innerText())}`);
  await s.step(`點「${TITLE}」`, mine.getByRole('link').first(), 'click');
  const tab = p.getByRole('link', { name: '推論', exact: true }).first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await s.step('點「推論」分頁', tab, 'click');
  const up = p.getByRole('form', { name: '上傳影像推論' });
  await expect(up).toBeVisible({ timeout: 30_000 });
  await s.step(`選 SYN-42-1021 的 CT（${FILES.length} 張）`, up.getByRole('button', { name: /選擇檔案/ }), { upload: FILES });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  const t0 = Date.now();
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await s.wait('等待推論完成', () => expect(title).toBeVisible({ timeout: 10 * 60_000 }));
  await p.waitForTimeout(3000);
  console.log(`[demo-09s] 推論 ${Math.round((Date.now() - t0) / 1000)} 秒：${flat(await p.locator('main').innerText()).slice(0, 1200)}`);
  const grid = p.getByRole('list', { name: '影像推論結果' });
  await s.step(SUBS[1].zh, (await grid.count()) ? grid : title, undefined, { zoom: false });
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-09-seg.png`, fullPage: true });
  await s.finish();
});
