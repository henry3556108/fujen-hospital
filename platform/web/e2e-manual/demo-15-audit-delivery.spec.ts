import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';

// 演示影片 15　稽核紀錄、資安合規與交付文件（D-01、D-02）：admin01。
// 一、「稽核與審核」：篩選本專案的紀錄 → 點一筆看詳情。稽核頁沒有「專案」篩選，改用「開始時間」＋「類別」篩，再點本專案（target＝project:<id>）的那一筆。
// 二、交付文件：平台上沒有開交付文件的頁面，暫用瀏覽器開 docs/delivery 資料夾（file://）代替檔案總管。
// 前置：demo-02（建專案）、demo-14（FHIR 同步）已跑過。

const NAME = process.env.DEMO_PROJECT || 'SMOKE-G1-肝癌 TACE 預後研究';
const DELIVERY = path.resolve(process.cwd(), '../../docs/delivery');

export const SUBS = [
  { zh: '所有操作都留有紀錄：誰、什麼時候、做了什麼。', en: 'Every action is logged: who did what, and when.' },
  { zh: '篩選今天、和專案有關的紀錄。', en: "Filter today's project-related records." },
  { zh: '按「查詢」。', en: 'Click "Search".' },
  { zh: '點本專案建立的那一筆。', en: 'Click the record of creating this project.' },
  { zh: '每筆紀錄都能看到細節，用來追查或稽核。', en: 'Each record shows details for tracing and audits.' },
  { zh: '交付文件放在交付資料夾。', en: 'Delivery documents are in the delivery folder.' },
  { zh: '平台使用的開源元件都列出授權，', en: 'All open-source components are listed with their licenses,' },
  { zh: '並做過漏洞掃描。', en: 'and scanned for vulnerabilities.' },
  { zh: '交付包含操作手冊和教育訓練教材。', en: 'Delivery includes user manuals and training materials.' },
];
const C = SUBS.map((x) => x.zh);

test('demo-15 稽核紀錄、資安合規與交付文件', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const pid = Number(psql(`select id from projects where name='${NAME.replace(/'/g, "''")}'`));
  expect(pid, `找不到專案 ${NAME}，請先跑 demo-02`).toBeGreaterThan(0);
  const s = await startScenario(browser, { id: 'demo-15', title: '稽核紀錄、資安合規與交付文件', role: 'admin01', manual: 'demo' });
  const p = s.page;
  s.section('目的', '查核本專案的操作紀錄，並展示授權清單、漏洞掃描報告、操作手冊與教育訓練教材。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.step(C[0], sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table).toBeVisible();
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  const fieldNames = await filter.locator('label').allInnerTexts();
  console.log(`[demo-15] 篩選欄位：${fieldNames.map((t) => t.trim()).join('、')}`);
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  await filter.getByLabel('開始時間').fill(today);
  await filter.getByLabel('類別').selectOption('project');
  await s.step(C[1], filter, undefined, { zoom: false });
  await s.step(C[2], filter.getByRole('button', { name: '查詢' }), 'click');
  const row = table.locator('tbody tr').filter({ hasText: `project:${pid}` }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  console.log(`[demo-15] 查到的列：${(await table.locator('tbody tr').allInnerTexts()).slice(0, 8).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  await s.step(C[3], row, 'click');
  const detail = p.getByRole('dialog').first();
  await expect(detail).toBeVisible();
  console.log(`[demo-15] 詳情：${(await detail.innerText()).replace(/\s+/g, ' ').slice(0, 400)}`);
  await s.step(C[4], detail, undefined, { zoom: false, settle: 1500 });

  // 交付文件：平台沒有頁面；無頭瀏覽器也不顯示 file:// 資料夾清單 → 用模擬的檔案總管視窗（內容讀真的檔案）代替
  const files = fs.readdirSync(DELIVERY).filter((f) => !f.startsWith('.')).sort();
  const docs: Record<string, string> = {};
  for (const f of ['第三方授權清單.md', '映像漏洞掃描報告.md', '教育訓練示範流程.md']) docs[f] = fs.readFileSync(path.join(DELIVERY, f), 'utf8').split('\n').slice(0, 60).join('\n');
  const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  await p.setContent(`<!doctype html><html><head><meta charset="utf-8"><title>檔案總管</title><style>
    body{margin:0;font:15px/1.6 "Noto Sans CJK TC",sans-serif;background:#fafafa}
    .bar{background:#2c2c2c;color:#ddd;padding:8px 14px}.path{padding:8px 14px;background:#eee;border-bottom:1px solid #ccc;font-family:monospace}
    ul{list-style:none;margin:0;padding:8px 14px}li{padding:4px 8px}a{color:#1a4fb4;text-decoration:none}
    pre{white-space:pre-wrap;padding:12px 16px;margin:0;font:13px/1.5 "Noto Sans Mono CJK TC",monospace;background:#fff}
  </style></head><body><div class="bar">檔案總管（示意）</div><div class="path">${esc(DELIVERY)}</div>
  <ul>${files.map((f) => `<li>${docs[f] ? `<a href="#" data-f="${esc(f)}">📄 ${esc(f)}</a>` : `📄 ${esc(f)}`}</li>`).join('')}</ul>
  <script>const D=${JSON.stringify(docs).replace(/</g, '\\u003c')};document.querySelectorAll('a[data-f]').forEach(a=>a.onclick=e=>{e.preventDefault();
    document.body.innerHTML='<div class="bar">'+a.dataset.f+'</div><pre></pre>';document.querySelector('pre').textContent=D[a.dataset.f];});</script></body></html>`);
  const listHtml = await p.content();
  await s.note(C[5]);
  for (const [i, f] of [[6, '第三方授權清單.md'], [7, '映像漏洞掃描報告.md'], [8, '教育訓練示範流程.md']] as const) {
    await s.step(C[i], p.getByRole('link', { name: new RegExp(f) }), 'click', { settle: 1500 });
    if (i < 8) await p.setContent(listHtml);
  }
  console.log(`[demo-15] 交付資料夾：${files.join('、')}`);

  s.section('完成後的樣子', '本專案從建立到資料交換的每個動作都查得到；交付文件齊全。');
  await s.finish();
});
