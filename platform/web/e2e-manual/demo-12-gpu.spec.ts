import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { adminApi } from './ops-common';
import { ROOT, startScenario, type Scenario } from './kit';

// 演示影片 12　GPU 資源管理（C-01）：獨佔、多個獨佔、排隊不插隊、共享同時執行、超過上限被拒、管理員調整順序、失敗後釋放。
// 腳本：docs/delivery/演示影片腳本-草稿.md 第 12 支。驗收模式（1 張卡切 3 塊：獨佔 24 GB ×2＋共享）。
// 「測試工作」分頁只有 Admin 進得去，所以由 admin01 代送（pi01、ra01 進不了管理後台，見 smoke G5 ISSUES）。
// 前置（鏡頭外、API）：建立 SMOKE-G5-獨佔（gpu-exclusive）、SMOKE-G5-共享（gpu-shared），pi01、md01（原為 ra01）加入成員。

export const SUBS: { zh: string; en: string }[] = [
  { zh: '目前一張 GPU 切成 3 個區塊：2 塊獨佔、1 塊共享。', en: 'One GPU is split into three blocks: two exclusive and one shared.' },
  { zh: '監控畫面以實體卡為單位，不會把區塊算成多張卡。', en: 'The dashboard counts physical cards, not blocks.' },
  { zh: '獨佔池的工作會拿到一整塊，不和別人共用。', en: 'An exclusive job gets a whole block to itself.' },
  { zh: '需要兩塊的工作，會等兩塊都空出來才開始。', en: 'A job needing two blocks waits until both are free.' },
  { zh: '後面的工作即使只要一塊，也不會插隊，照號碼牌順序。', en: 'A later job needing just one block does not jump the queue.' },
  { zh: '共享池可以同時跑多件小工作。', en: 'The shared pool runs several small jobs at the same time.' },
  { zh: '超過上限的工作在送出時就會被擋下，並說明怎麼調整。', en: 'Jobs over the limit are rejected at submission with advice on how to fix them.' },
  { zh: '管理員可以視需要調整排隊順序，號碼牌保持不變。', en: 'Admins can reorder the queue; ticket numbers stay the same.' },
  { zh: '工作失敗時資源會馬上釋放，下一個工作接著執行。', en: 'When a job fails, its resources are released and the next job starts.' },
  { zh: '之後擴充成三張卡時，只要改設定，運作方式不變。', en: 'With three cards later, only the settings change—everything else works the same.' },
];

const EXCL = 'SMOKE-G5-獨佔';
const SHARED = 'SMOKE-G5-共享';
const OBS = path.join(ROOT, 'observations-12.md');
const t0 = Date.now();

function obs(line: string) {
  fs.mkdirSync(path.dirname(OBS), { recursive: true });
  fs.appendFileSync(OBS, `- [${((Date.now() - t0) / 1000).toFixed(0)}s ${new Date().toLocaleTimeString('zh-TW', { hour12: false })}] ${line}\n`);
}

/** 鏡頭外前置：兩個專案＋成員（已存在就沿用） */
async function ensureProjects(p: Page): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, group, user, role] of [
    [EXCL, 'gpu-exclusive', 'pi01', 'principal_investigator'],
    [SHARED, 'gpu-shared', 'md01', 'medical_doctor'], // 原為 ra01（正式機 ra01 登不進去，G1-19）
  ] as const) {
    let id = psql(`select id from projects where name='${name}'`);
    if (!id) {
      const r = await adminApi(p, 'POST', '/api/admin/projects', { name, description: 'G5 smoke：GPU 資源管理', gpu_group: group });
      if (r.status >= 300) throw new Error(`建立 ${name} 失敗：HTTP ${r.status} ${JSON.stringify(r.body)}`);
      id = psql(`select id from projects where name='${name}'`);
    }
    const uid = psql(`select id from users where username='${user}'`);
    const m = await adminApi(p, 'PUT', `/api/admin/projects/${id}/members/${uid}`, { role });
    if (m.status >= 300) throw new Error(`加入成員 ${user} 失敗：HTTP ${m.status} ${JSON.stringify(m.body)}`);
    out[name] = Number(id);
  }
  return out;
}

const tabs = (p: Page) => p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
const jobsTable = (p: Page) => p.getByRole('table', { name: '工作列表' });
const jobRow = (p: Page, id: number) => jobsTable(p).getByRole('row').filter({ has: p.getByRole('rowheader', { name: String(id), exact: true }) });

/** 測試工作分頁：選專案、填秒數、GPU 張數與 VRAM，送出；回傳工作 ID */
async function submit(
  s: Scenario,
  caption: string,
  o: { project: string; seconds: number; count?: number; vramGb?: string; fail?: boolean },
  steps: { showProject?: boolean; showCount?: boolean; showVram?: boolean } = {},
): Promise<{ id: number; notice: string }> {
  const p = s.page;
  const picker = p.getByLabel('送出到專案');
  if ((await picker.locator('option:checked').innerText()).trim() !== o.project) {
    if (steps.showProject) await s.step(`「送出到專案」選 ${o.project}`, picker, { select: { label: o.project } });
    else await picker.selectOption({ label: o.project });
    await expect(p.getByText(`專案「${o.project}」的排程工作`)).toBeVisible();
  }
  await p.getByLabel('執行秒數（1–3600）').fill(String(o.seconds));
  const fail = p.getByLabel('讓這件工作以失敗結束（測試佇列不會卡住）');
  if ((await fail.isChecked()) !== Boolean(o.fail)) {
    if (o.fail) await s.step('勾選「讓這件工作以失敗結束」', fail, 'click');
    else await fail.click();
  }
  const adv = p.locator('details.training-details');
  if ((await adv.getAttribute('open')) === null) await adv.locator('summary').first().click();
  const count = p.getByLabel('GPU 張數（區塊數）');
  await expect(count).toBeVisible();
  if (o.count && o.count > 1) {
    await expect(count).toBeEnabled();
    if (steps.showCount) await s.step(`「GPU 張數」選 ${o.count}`, count, { select: String(o.count) });
    else await count.selectOption(String(o.count));
  } else if (await count.isEnabled()) {
    await count.selectOption('1');
  }
  const vd = p.locator('details.gpu-req__vram');
  const vram = p.getByLabel('每張需要的 VRAM（GB，空白＝用平台預估）');
  if (o.vramGb) {
    if ((await vd.getAttribute('open')) === null) await vd.locator('summary').click();
    if (steps.showVram) await s.step(`「每張需要的 VRAM」填 ${o.vramGb}`, vram, { fill: o.vramGb });
    else await vram.fill(o.vramGb);
  } else if ((await vd.getAttribute('open')) !== null) {
    await vram.fill('');
  }
  await expect(p.getByTestId('vram-summary')).not.toHaveText('由平台預估', { timeout: 10_000 }).catch(() => undefined);
  obs(`送出前 VRAM 摘要：${await p.getByTestId('vram-summary').innerText().catch(() => '?')}`);
  const before = Number(psql(`select coalesce(max(id),0) from jobs`));
  await s.step(caption, p.getByRole('button', { name: '送出工作' }), 'click');
  const toast = p.getByText(/^已送出工作 \d+/);
  const rejected = p.getByText('工作沒有送出');
  await expect(toast.or(rejected).first()).toBeVisible({ timeout: 20_000 });
  if (await rejected.isVisible()) return { id: 0, notice: await rejected.locator('xpath=ancestor::*[@role="alert" or contains(@class,"alert")][1]').innerText().catch(() => '') };
  const notice = await toast.innerText();
  const id = Number(/已送出工作 (\d+)/.exec(notice)![1]);
  expect(id).toBeGreaterThan(before);
  obs(`送出 ${o.project} 工作 ${id}：${notice}`);
  return { id, notice };
}

async function rowText(p: Page, id: number) {
  return (await jobRow(p, id).innerText().catch(() => '')).replace(/\s+/g, ' ');
}

async function waitStatus(p: Page, id: number, label: string, timeout = 180_000) {
  await expect(jobRow(p, id).getByText(label, { exact: true })).toBeVisible({ timeout });
}

async function capacityText(p: Page, queue: string): Promise<string> {
  const r = await adminApi(p, 'GET', '/api/admin/queues');
  const qs = (r.body as { queue: string; capacity?: unknown; pending?: unknown; running?: unknown }[]) ?? [];
  const q = qs.find((x) => x.queue === queue);
  return JSON.stringify(q?.capacity ?? null);
}

test('12 GPU 資源管理', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const s = await startScenario(browser, { id: 'demo-12', title: 'GPU 資源管理（獨佔、共享、排隊、上限）', role: 'admin01', manual: '演示影片' });
  const p = s.page;
  fs.writeFileSync(OBS, `# 12 觀察紀錄（${new Date().toISOString()}）\n\n`);
  const ids = await ensureProjects(p);
  obs(`專案：${JSON.stringify(ids)}`);
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  s.section('目的', '示範 GPU 號碼牌排程：獨佔、多個區塊、排隊不插隊、共享同時執行、超過上限被拒、管理員調整順序、失敗後釋放。');
  s.section('開始前準備', `驗收模式：1 張卡切 3 個區塊（獨佔 24 GB ×2、共享 1 塊）。專案 ${EXCL} 綁 gpu-exclusive、${SHARED} 綁 gpu-shared。測試工作宣告 4 GB。`);

  // 1. GPU 容量與區塊
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  await s.step('按「GPU 容量與區塊」分頁', tabs(p).getByRole('link', { name: 'GPU 容量與區塊', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '區塊' })).toBeVisible();
  await s.step(SUBS[0].zh, p.getByRole('table', { name: '區塊' }), undefined, { zoom: false });
  await s.step('兩個池的上限', p.getByRole('region', { name: '兩個池的上限' }));
  obs(`區塊表：${(await p.getByRole('table', { name: '區塊' }).innerText()).replace(/\s+/g, ' ')}`);
  obs(`池上限：${(await p.getByRole('region', { name: '兩個池的上限' }).innerText()).replace(/\s+/g, ' ')}`);

  // 2. GPU Dashboard
  await s.step('按「GPU Dashboard」分頁', tabs(p).getByRole('link', { name: 'GPU Dashboard', exact: true }), 'click');
  const cardList = p.getByRole('list', { name: 'GPU Dashboard' });
  await expect(cardList).toBeVisible();
  await s.step(SUBS[1].zh, cardList, undefined, { zoom: false });
  obs(`Dashboard 卡片數：${await cardList.getByRole('listitem').filter({ has: p.locator('strong', { hasText: /^GPU \d+（/ }) }).count()}`);

  // 3. 獨佔：1 塊
  await s.step('按「測試工作」分頁', tabs(p).getByRole('link', { name: '測試工作', exact: true }), 'click');
  await expect(p.getByRole('form', { name: '送出工作' })).toBeVisible();
  const a = await submit(s, '送出 1 塊的工作（會在 6 分鐘後失敗）', { project: EXCL, seconds: 360, count: 1, fail: true }, { showProject: true });
  await s.wait('工作直接開始執行', () => waitStatus(p, a.id, '執行中'));
  obs(`A=${a.id} 執行：${await rowText(p, a.id)}`);
  await s.step(SUBS[2].zh, jobRow(p, a.id), undefined, { zoom: false });

  // 4. 多個獨佔：2 塊
  const b = await submit(s, '再送一件要 2 塊的工作', { project: EXCL, seconds: 60, count: 2 }, { showCount: true });
  await s.wait('工作等待中，顯示等待原因', () => expect(jobRow(p, b.id).getByText(/等待原因：/)).toBeVisible({ timeout: 60_000 }));
  obs(`B=${b.id} 等待：${await rowText(p, b.id)}`);
  await s.step(SUBS[3].zh, jobRow(p, b.id).locator('.gpu-wait'));

  // 5. 排隊不插隊：1 塊
  const c = await submit(s, '再送一件只要 1 塊的工作', { project: EXCL, seconds: 60, count: 1 });
  await s.wait('雖然還有空塊，仍在等待', () => expect(jobRow(p, c.id).getByText(/等待原因：/)).toBeVisible({ timeout: 60_000 }));
  await p.waitForTimeout(6000); // 多看幾輪，確認真的沒有插隊
  obs(`C=${c.id} 等待：${await rowText(p, c.id)}`);
  obs(`獨佔池容量：${await capacityText(p, 'gpu-exclusive')}`);
  await expect(jobRow(p, c.id).getByText('等待中', { exact: true })).toBeVisible();
  await s.step(SUBS[4].zh, jobRow(p, c.id).locator('.gpu-wait'));

  // 6. 共享：2 件 4 GB 同時
  const d = await submit(s, '送出共享池的工作', { project: SHARED, seconds: 120 }, { showProject: true });
  const e = await submit(s, '再送一件共享池的工作', { project: SHARED, seconds: 120 });
  await s.wait('兩件同時執行', async () => {
    await waitStatus(p, d.id, '執行中');
    await waitStatus(p, e.id, '執行中');
  });
  obs(`D=${d.id}：${await rowText(p, d.id)}`);
  obs(`E=${e.id}：${await rowText(p, e.id)}`);
  obs(`共享池容量：${await capacityText(p, 'gpu-shared')}`);
  await s.step(SUBS[5].zh, jobsTable(p).locator('tbody tr').first(), undefined, { zoom: false });

  // 7. 超過上限：30 GB
  const f = await submit(s, '送出一件 VRAM 30 GB 的工作', { project: SHARED, seconds: 30, vramGb: '30' }, { showVram: true });
  obs(`F 送出 30 GB：id=${f.id}；${f.notice.replace(/\s+/g, ' ')}`);
  const rej = p.getByText('工作沒有送出');
  await expect(rej).toBeVisible();
  await s.step(SUBS[6].zh, rej.locator('xpath=..'));
  await p.getByLabel('每張需要的 VRAM（GB，空白＝用平台預估）').fill('');

  // 8. 管理員調整順序：把 C 調到 B 前面
  await s.step('按「佇列排程」分頁', tabs(p).getByRole('link', { name: '佇列排程', exact: true }), 'click');
  const qx = p.getByRole('table', { name: '佇列 gpu-exclusive' });
  await expect(qx).toBeVisible();
  obs(`佇列頁（調整前）：${(await qx.innerText()).replace(/\s+/g, ' ')}`);
  obs(`獨佔池容量列：${await p.getByTestId('capacity-gpu-exclusive').innerText().catch(() => '?')}`);
  const ticketC = await qx.getByRole('row').filter({ has: p.getByRole('rowheader', { name: String(c.id), exact: true }) }).locator('.gpu-ticket').innerText();
  await s.step(`按工作 ${c.id} 的「↑」上移`, p.getByRole('button', { name: `上移工作 ${c.id}` }), 'click');
  await s.step('按「套用順序」', p.getByRole('button', { name: '套用 gpu-exclusive 的順序' }), 'click');
  obs(`套用後（未重新整理）：${(await qx.innerText()).replace(/\s+/g, ' ')}`);
  // 佇列頁不會自動更新（smoke G5-08）：按「重新整理」直到看到執行中
  const tApply = Date.now();
  await s.wait('調整後的工作開始執行', () =>
    expect(async () => {
      await p.getByRole('main').getByRole('button', { name: '重新整理' }).click();
      await expect(qx.getByRole('row').filter({ has: p.getByRole('rowheader', { name: String(c.id), exact: true }) })).toContainText(/執行中|即將開始/, { timeout: 3000 });
    }).toPass({ timeout: 90_000, intervals: [3000] }),
  );
  obs(`套用順序後 ${((Date.now() - tApply) / 1000).toFixed(0)} 秒看到 C 執行中／即將開始（需按重新整理）`);
  const rowC = qx.getByRole('row').filter({ has: p.getByRole('rowheader', { name: String(c.id), exact: true }) });
  expect(await rowC.locator('.gpu-ticket').innerText()).toBe(ticketC);
  obs(`佇列頁（調整後）：${(await qx.innerText()).replace(/\s+/g, ' ')}`);
  await s.step(SUBS[7].zh, rowC.locator('.gpu-ticket'));

  // 9. 失敗釋放：A 失敗 → B（2 塊）接上
  await s.step('回到「測試工作」分頁', tabs(p).getByRole('link', { name: '測試工作', exact: true }), 'click');
  if ((await p.getByLabel('送出到專案').locator('option:checked').innerText()).trim() !== EXCL) {
    await s.step(`「送出到專案」選 ${EXCL}`, p.getByLabel('送出到專案'), { select: { label: EXCL } });
  }
  const tA = Date.now();
  await s.wait('等第一件工作失敗', () => waitStatus(p, a.id, '失敗', 10 * 60_000));
  obs(`A 失敗：${await rowText(p, a.id)}`);
  const tFail = Date.now();
  await s.wait('下一件工作接著執行', () => waitStatus(p, b.id, '執行中', 5 * 60_000));
  obs(`B 開始（A 失敗後 ${((Date.now() - tFail) / 1000).toFixed(0)} 秒；等 A 失敗共 ${((tFail - tA) / 1000).toFixed(0)} 秒）：${await rowText(p, b.id)}`);
  await s.step(SUBS[8].zh, jobsTable(p).locator('tbody'), undefined, { zoom: false });

  // 10. 三卡（口白）：回到容量頁
  await s.step('按「GPU 容量與區塊」分頁', tabs(p).getByRole('link', { name: 'GPU 容量與區塊', exact: true }), 'click');
  await s.note(SUBS[9].zh);

  s.section('完成後的樣子', '工作列表看得到號碼牌、等待原因、使用的區塊；失敗的工作釋放區塊後，下一號接著執行。');
  await s.finish();
});
