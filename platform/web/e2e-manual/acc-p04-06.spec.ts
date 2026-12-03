import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_ALLOW, ensureProject, flat, uploadDicomB } from './acc-common-B';
import { startScenario } from './kit';

// 四-6：Admin 在管理後台替專案 ZZ素材_影像清單 上傳 Accession Number 清單（ZZB0301–ZZB0304），
// 專案成員 md01 只看得到清單內的影像，搜尋清單外的 ZZB0305 查無結果。
// 鏡頭外：重建專案、ra01 上傳 6 個研究（ZZB0301–ZZB0306）。專案是本節自建，清單不還原（重跑時會重建專案）。
test('P04-06 以 Accession Number 限制專案影像', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  await ensureProject(browser, P_ALLOW, undefined, true);
  await uploadDicomB(browser, 'ra01', P_ALLOW, B.allowDicom);
  const s = await startScenario(browser, { id: 'P04-06', title: '以 Accession Number 清單限制專案能存取的影像', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', `專案「${P_ALLOW}」已匯入 6 個研究（Accession Number ZZB0301～ZZB0306）。清單檔「Accession清單.txt」只列 ZZB0301～ZZB0304，每行一個：\n\n\`\`\`\n${fs.readFileSync(B.allowList, 'utf8').trim()}\n\`\`\``);

  // Admin 設定清單
  await s.step('按左側選單的「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const table = p.getByRole('table', { name: '專案列表' });
  await s.step(`在專案列表點「${P_ALLOW}」`, table.getByRole('link', { name: P_ALLOW, exact: true }), 'click');
  await expect(p).toHaveURL(/\/admin\/projects\/\d+/);
  await s.step('點「Accession Number 清單」分頁', p.locator('main').getByRole('link', { name: 'Accession Number 清單', exact: true }), 'click');
  const form = p.getByRole('form', { name: '設定 Accession Number 清單' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await s.step('按「選擇檔案」，選 Accession 清單檔', form.getByRole('button', { name: '選擇檔案' }), { upload: B.allowList }, {
    detail: '支援 .csv、.txt（每行一個 Accession），也可以直接貼在下方文字框。',
  });
  const diff = form.getByRole('group', { name: '與目前清單的差異' });
  await expect(diff).toContainText('4');
  await s.step('右側顯示新清單筆數與差異', diff, undefined);
  await s.step('下方「預覽」列出每一筆變更', form.getByRole('table', { name: '變更預覽' }), undefined, { zoom: false });
  await s.step('勾選「已確認變更範圍」', form.getByRole('checkbox', { name: /已確認變更範圍/ }), 'click');
  await s.step('按「儲存清單」', form.getByRole('button', { name: '儲存清單' }), 'click');
  const ok = p.getByText(/已儲存 Accession Number 清單，共 4 筆/);
  await expect(ok).toBeVisible({ timeout: 30_000 });
  await s.step('上方顯示「已儲存 Accession Number 清單，共 4 筆」', ok, undefined);

  // 成員看到的樣子
  await s.switchUser('md01', P_ALLOW);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（以專案成員 md01 登入）按「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-06] 影像清單：${flat(await list.innerText()).slice(0, 300)}`);
  await expect(list).not.toContainText('ZZB0305');
  await s.step('影像清單只有清單內的 4 個研究', list, undefined, { zoom: false, detail: 'ZZB0305、ZZB0306 已匯入專案，但不在清單內，所以不顯示。' });
  await s.step('點「Accession Number 清單」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: 'Accession Number 清單' }), 'click');
  await expect(p.getByRole('heading', { name: 'Accession Number 清單' })).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('成員看到的清單（唯讀，由系統管理者設定）');

  await s.step('按左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  const q = p.locator('#pending-q');
  await expect(q).toBeVisible({ timeout: 30_000 });
  await s.step('「搜尋」輸入清單外的 ZZB0305', q);
  await q.fill('ZZB0305');
  await p.waitForTimeout(800);
  const studies = p.getByRole('table', { name: '研究清單' });
  await expect(studies).not.toContainText('ZZB0305');
  console.log(`[P04-06] 搜尋 ZZB0305：${flat(await p.locator('main').innerText()).slice(-200)}`);
  await s.note('查無結果');
  await s.step('改輸入清單內的 ZZB0301', q);
  await q.fill('ZZB0301');
  await expect(studies).toContainText('ZZB0301', { timeout: 30_000 });
  await s.step('列出 ZZB0301', studies, undefined);
  await s.finish();
});
