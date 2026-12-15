import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario, type Scenario } from './kit';

// 演示影片 15　稽核紀錄、資安合規與交付文件（D-01、D-02）：admin01、pi01。
// 一、admin01「稽核與審核」：選專案＋開始時間篩出本專案的紀錄（對象直接顯示專案名稱）→ 點一筆看詳情。
// 二、pi01「專案設定」也看得到本專案的稽核紀錄（計畫主持人只看自己專案）。
// 三、交付文件：最新的 ~/fujen-prod/交付/院方交付文件_<日期>：授權清單、漏洞掃描報告、操作手冊。
//     平台沒有開交付文件的頁面，無頭瀏覽器也不顯示 file:// 資料夾，用「檔案總管（示意）」列出真實檔名，PDF 顯示第一頁（pdftoppm 轉圖）。
// 四、片尾：研究流程總覽圖（~/fujen-prod/demo/素材/流程總覽圖.png）。
// 交付資料夾、總覽圖不存在，或平台還沒有專案篩選／專案稽核時：在鏡頭外略過該步並 console.warn，不讓整支失敗。
// 前置：demo-02（建專案、pi01 是計畫主持人）、demo-14（FHIR 同步）已跑過。

const NAME = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
const DELIVERY_ROOT = process.env.DEMO_DELIVERY_ROOT || '/home/manager/fujen-prod/交付';
const OVERVIEW = process.env.DEMO_OVERVIEW || '/home/manager/fujen-prod/demo/素材/流程總覽圖.png';

export const SUBS = [
  { zh: '所有操作都留有紀錄：誰、什麼時候、做了什麼。', en: 'Every action is logged: who did what, and when.' },
  { zh: '選擇專案和開始時間，篩出本專案的紀錄。', en: "Choose the project and start time to filter this project's records." },
  { zh: '按「查詢」。', en: 'Click "Search".' },
  { zh: '對象顯示專案名稱，點一筆看詳情。', en: 'Targets show the project name; click a record for details.' },
  { zh: '每筆紀錄都能看到細節，用來追查或稽核。', en: 'Each record shows details for tracing and audits.' },
  { zh: '計畫主持人在「專案設定」也能查本專案紀錄。', en: "The principal investigator can view this project's records in Project settings." },
  { zh: '交付文件放在交付資料夾。', en: 'Delivery documents are in the delivery folder.' },
  { zh: '平台使用的開源元件都列出授權，', en: 'All open-source components are listed with their licenses,' },
  { zh: '並做過漏洞掃描。', en: 'and scanned for vulnerabilities.' },
  { zh: '交付包含操作手冊、授權清單和漏洞掃描報告。', en: 'Delivery includes user manuals, the license list and the vulnerability scan report.' },
  { zh: '從開專案到資料交換，研究流程都在平台上完成。', en: 'From project setup to data exchange, the whole research workflow runs on the platform.' },
];
const C = SUBS.map((x) => x.zh);

const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reEsc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 最新的「院方交付文件_<日期>」資料夾；沒有就回 null */
function deliveryDir(): string | null {
  if (!fs.existsSync(DELIVERY_ROOT)) return null;
  const dirs = fs
    .readdirSync(DELIVERY_ROOT)
    .filter((f) => /^院方交付文件_/.test(f) && fs.statSync(path.join(DELIVERY_ROOT, f)).isDirectory())
    .sort();
  return dirs.length ? path.join(DELIVERY_ROOT, dirs[dirs.length - 1]) : null;
}

/** 第一層檔名或資料夾名符合的文件（資料夾就取裡面第一個 PDF） */
function findDoc(dir: string, re: RegExp): string | null {
  const hits: string[] = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!re.test(f)) continue;
    const full = path.join(dir, f);
    if (fs.statSync(full).isDirectory()) {
      for (const g of fs.readdirSync(full).sort()) if (/\.pdf$/i.test(g)) hits.push(path.join(full, g));
    } else hits.push(full);
  }
  return hits.find((h) => /\.pdf$/i.test(h)) ?? hits[0] ?? null;
}

/** PDF 第一頁轉 PNG（data URL）；沒有 pdftoppm 或轉檔失敗回 null */
function pdfFirstPage(file: string): string | null {
  try {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'demo15-')), 'p');
    execFileSync('pdftoppm', ['-png', '-r', '70', '-f', '1', '-l', '1', '-singlefile', file, out], { stdio: 'ignore' });
    return `data:image/png;base64,${fs.readFileSync(`${out}.png`).toString('base64')}`;
  } catch {
    return null;
  }
}

const STYLE = `body{margin:0;font:16px/1.6 "Noto Sans CJK TC",sans-serif;background:#fafafa}
  .bar{background:#2c2c2c;color:#ddd;padding:8px 14px}.path{padding:8px 14px;background:#eee;border-bottom:1px solid #ccc;font-family:monospace}
  ul{list-style:none;margin:0;padding:8px 14px}li{padding:6px 8px}li a{color:#1a4fb4;text-decoration:none}
  .page{display:flex;justify-content:center;padding:16px;background:#666;min-height:100vh;box-sizing:border-box}.page img{max-height:860px;box-shadow:0 2px 12px #0008;background:#fff}`;

async function folderView(p: Page, dir: string) {
  const items = fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith('.'))
    .sort()
    .map((f) => `<li><a href="#">${fs.statSync(path.join(dir, f)).isDirectory() ? '📁' : '📄'} ${esc(f)}</a></li>`)
    .join('');
  await p.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><title>檔案總管</title><style>${STYLE}</style></head><body><div class="bar">檔案總管（示意）</div><div class="path">${esc(dir)}</div><ul>${items}</ul></body></html>`,
  );
}

/** 在資料夾清單指出文件 → 顯示文件第一頁 */
async function openDoc(s: Scenario, caption: string, dir: string, file: string) {
  const p = s.page;
  const top = path.relative(dir, file).split(path.sep)[0];
  await folderView(p, dir);
  await s.step(caption, p.getByRole('link', { name: new RegExp(reEsc(top)) }), undefined, { settle: 400 });
  const img = /\.pdf$/i.test(file) ? pdfFirstPage(file) : null;
  const name = esc(path.basename(file));
  await p.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title><style>${STYLE}</style></head><body><div class="bar">${name}</div>${
      img ? `<div class="page"><img alt="${name}" src="${img}"></div>` : `<div class="path">${esc(file)}</div>`
    }</body></html>`,
  );
  await s.note(caption, { hold: 2500 });
}

test('demo-15 稽核紀錄、資安合規與交付文件', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const pid = Number(psql(`select id from projects where name='${NAME.replace(/'/g, "''")}'`));
  expect(pid, `找不到專案 ${NAME}，請先跑 demo-02`).toBeGreaterThan(0);
  const s = await startScenario(browser, { id: 'demo-15', title: '稽核紀錄、資安合規與交付文件', role: 'admin01', manual: 'demo' });
  const p = s.page;
  s.section('目的', '查核本專案的操作紀錄，並展示授權清單、漏洞掃描報告與操作手冊。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  // ---------------------------------------------------------------- 一、稽核（admin01）
  await s.step(C[0], sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table).toBeVisible();
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  console.log(`[demo-15] 篩選欄位：${(await filter.locator('label').allInnerTexts()).map((t) => t.trim()).join('、')}`);
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  await filter.getByLabel('開始時間').fill(today);
  const projectFilter = filter.getByLabel('專案', { exact: true });
  const byProject = (await projectFilter.count()) > 0;
  if (byProject) await projectFilter.selectOption({ label: NAME });
  else {
    console.warn('[demo-15] 稽核頁沒有「專案」篩選（G1-22 尚未部署），改用類別＝專案');
    await filter.getByLabel('類別').selectOption('project');
  }
  await s.step(C[1], filter, undefined, { zoom: false });
  await s.step(C[2], filter.getByRole('button', { name: '查詢' }), 'click');
  const rows = table.locator('tbody tr');
  const row = rows.filter({ hasText: byProject ? `專案「${NAME}」` : `project:${pid}` }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  console.log(`[demo-15] 查到的列：${(await rows.allInnerTexts()).slice(0, 8).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  await s.step(C[3], row, 'click');
  const detail = p.getByRole('dialog').first();
  await expect(detail).toBeVisible();
  console.log(`[demo-15] 詳情：${(await detail.innerText()).replace(/\s+/g, ' ').slice(0, 400)}`);
  await s.step(C[4], detail, undefined, { zoom: false, settle: 1500 });
  await p.keyboard.press('Escape');

  // ---------------------------------------------------------------- 二、pi01 在「專案設定」看本專案稽核
  await s.switchUser('pi01', NAME);
  await p.goto('/project-settings');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const piTitle = p.getByRole('heading', { name: '本專案稽核紀錄' });
  if (await piTitle.count()) {
    const piTable = p.getByRole('table', { name: '稽核紀錄' });
    await expect(piTable.locator('tbody tr').first()).toBeVisible({ timeout: 15_000 });
    await s.step(C[5], piTable, undefined, { zoom: false, settle: 1200 });
  } else {
    console.warn('[demo-15] 「專案設定」沒有本專案稽核紀錄（G4-05 尚未部署），略過');
  }

  // ---------------------------------------------------------------- 三、交付文件
  const dir = deliveryDir();
  if (!dir) {
    console.warn(`[demo-15] 找不到交付資料夾 ${DELIVERY_ROOT}/院方交付文件_<日期>，略過交付文件`);
  } else {
    console.log(`[demo-15] 交付資料夾 ${dir}：${fs.readdirSync(dir).join('、')}`);
    await folderView(p, dir);
    await s.note(C[6], { hold: 1500 });
    const docs: [number, RegExp][] = [
      [7, /授權/],
      [8, /漏洞|掃描/],
      [9, /操作手冊|使用者手冊|教育訓練/],
    ];
    for (const [i, re] of docs) {
      const file = findDoc(dir, re);
      if (!file) {
        console.warn(`[demo-15] 交付資料夾裡沒有符合 ${re} 的文件，略過「${C[i]}」`);
        continue;
      }
      console.log(`[demo-15] 開啟 ${file}`);
      await openDoc(s, C[i], dir, file);
    }
  }

  // ---------------------------------------------------------------- 四、片尾：研究流程總覽圖
  if (fs.existsSync(OVERVIEW)) {
    const img = `data:image/png;base64,${fs.readFileSync(OVERVIEW).toString('base64')}`;
    await p.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><title>研究流程總覽</title><style>body{margin:0;background:#fff;display:flex;align-items:center;justify-content:center;height:100vh}img{max-width:100%;max-height:100vh}</style></head><body><img alt="研究流程總覽" src="${img}"></body></html>`,
    );
    await s.note(C[10], { hold: 3000 });
  } else {
    console.warn(`[demo-15] 找不到片尾總覽圖 ${OVERVIEW}，略過`);
  }

  s.section('完成後的樣子', '本專案從建立到資料交換的每個動作都查得到（系統管理者與計畫主持人都能查）；交付文件齊全。');
  await s.finish();
});
