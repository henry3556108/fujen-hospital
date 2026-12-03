import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, EVIDENCE, MANUAL, P_IMG, P_IMPORT, ensureProject, flat, uploadDicomB } from './acc-common-B';
import { startScenario, type Scenario } from './kit';

// 四-3（ra01）：只匯入影像 → 只匯入標註（配到已存在的影像；makesense 依檔名配到已匯入 DICOM 的 SOP Instance UID）
// → 影像與標註同時匯入 → 匯入只進入指定專案。鏡頭外先重建 ZZ素材_影像匯入，並上傳 3 個 DICOM 研究（makesense 配對用）。
const F = B.fmt;
const files = (dir: string, re: RegExp) => fs.readdirSync(`${F}/${dir}`).filter((n) => re.test(n)).sort().map((n) => `${F}/${dir}/${n}`);

async function bundle(s: Scenario, p: Page, what: string, list: string[], caption: string, detail?: string) {
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const btn = p.getByRole('list', { name: '資料來源' }).getByRole('button', { name: /^匯入影像與標註檔/ });
  await s.step('資料來源選「匯入影像與標註檔」', btn, 'click');
  const form = p.getByRole('form', { name: '匯入影像與標註檔' });
  await s.step(`按「選擇檔案」，${what}`, form.getByRole('button', { name: '選擇檔案' }), { upload: list }, detail ? { detail } : {});
  await s.step(`按「上傳到「${P_IMPORT}」」`, form.getByRole('button', { name: /^上傳到「/ }), 'click');
  const r = form.getByRole('region', { name: '影像與標註檔匯入結果' });
  await s.wait('等待匯入完成', () => expect(r).toContainText(/新增 \d+、重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P04-03] ${what}：${flat(await r.innerText()).slice(0, 160)}`);
  await s.step(caption, r.locator('dl.rd-import__stats').or(r).first(), undefined, { zoom: false });
  await s.step('按「看檔案與配對」', form.getByRole('link', { name: '看檔案與配對' }), 'click');
  const table = p.getByRole('table', { name: '檔案列表' });
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  return table;
}

test('P04-03 影像與標註個別或同時匯入並配對', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  await ensureProject(browser, P_IMPORT, undefined, true);
  await uploadDicomB(browser, 'ra01', P_IMPORT, `${F}/DICOM`);
  const s = await startScenario(browser, { id: 'P04-03', title: '影像與標註個別或同時匯入、配對到指定專案', role: 'ra01', manual: MANUAL, project: P_IMPORT });
  const p = s.page;
  s.section('說明', [
    `專案「${P_IMPORT}」已先匯入 3 個 DICOM 研究（ZZB0401～ZZB0403）。本節示範：只匯入影像、只匯入標註（配到已存在的影像）、影像與標註一起匯入，以及匯入只進入指定的專案。`,
    '配對規則（畫面說明）：NIfTI／ITK 檔名以 _image、_label 結尾者依同名配對；makesense 標註依檔名配到已匯入的 DICOM（找到該影像的 SOP Instance UID）。先匯入標註、後匯入影像也可以，每次匯入後會重新配對尚未配對的標註。',
  ].join('\n\n'));

  // 匯入時指定專案
  await s.step(`頂端「目前專案」是 ${P_IMPORT}`, p.locator('select#project-switcher'), undefined, {
    detail: '匯入的檔案只會進到目前專案；要匯入別的專案，先在這裡切換。',
  });

  // ① 只匯入影像
  let table = await bundle(s, p, '只選 3 個影像檔（_image.nii.gz）', files('NIfTI-乙', /_image\.nii\.gz$/), '只匯入影像：新增 3 個檔案');
  await s.step('「檔案與配對」列出 3 個影像', table, undefined, { zoom: false });

  // ② 只匯入標註（配到已存在的影像）
  table = await bundle(s, p, '只選 3 個標註檔（_label.nii.gz）', files('NIfTI-乙', /_label\.nii\.gz$/), '只匯入標註：新增 3 個檔案');
  await expect(table.getByRole('row').filter({ hasText: 'zzb_nb01_label' })).toContainText('已配對');
  await s.step('標註自動配到先前匯入的影像', table, undefined, {
    zoom: false,
    detail: '「配對」顯示已配對，「配對對象」是同名的 _image 檔。',
  });
  table = await bundle(s, p, '只選 3 份 makesense JSON', files('makesense', /\.json$/), '只匯入 makesense 標註：新增 3 個檔案', 'JSON 內每張影像的 file_name（例如 ZZB0401/IM_001.dcm）對應已匯入的 DICOM 檔。');
  const ms = table.getByRole('row').filter({ hasText: 'zzb_makesense_01' });
  await expect(ms).toContainText('已配對');
  await s.step('makesense 標註配到已匯入的 DICOM 研究', table.getByRole('row').filter({ hasText: 'makesense' }).first(), undefined, {
    detail: '「配對對象」寫出配到的研究（Accession Number、檢查描述與張數），配對依據是 DICOM 影像的 SOP Instance UID。',
  });

  // ③ 影像與標註同時匯入
  table = await bundle(s, p, '同時選 3 組影像＋標註（.mha）', files('ITK-乙', /\.mha$/), '同時匯入：新增 6 個檔案');
  await expect(table.getByRole('row').filter({ hasText: 'zzb_mb03_label' })).toContainText('已配對');
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await s.step('同時匯入的影像與標註也已配對', table.getByRole('row').filter({ hasText: /zzb_mb0\d_label/ }).last(), undefined);
  const st = p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ });
  console.log(`[P04-03] ${flat(await st.innerText())}`);

  // 鏡頭外：預期標註疊圖的位置（工作台）存一張原圖給素材（不進手冊）
  await p.goto('/data/imaging');
  await p.getByRole('table', { name: '影像清單' }).getByRole('link', { name: /ZZB0401/ }).first().click();
  await p.getByRole('link', { name: /開始標註/ }).or(p.getByRole('button', { name: /開始標註/ })).first().click();
  const vp = p.getByTestId('viewport').first();
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.getByRole('button', { name: '下一張', exact: true }).click();
  await expect(p.getByTestId('image-position')).toContainText('2 / 4');
  await p.waitForTimeout(1500);
  fs.mkdirSync(`${EVIDENCE}/04`, { recursive: true });
  await p.screenshot({ path: `${EVIDENCE}/04/p04-03_S4.png` });

  // ④ 只出現在指定專案
  await p.goto('/data/imaging/files');
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await s.step(`頂端「目前專案」切到 ${P_IMG}`, p.locator('select#project-switcher'), { select: { label: P_IMG } });
  await expect(p.locator('select#project-switcher option:checked')).toHaveText(P_IMG);
  await p.goto('/data/imaging/files');
  await expect(table.getByText('這個專案還沒有 NIfTI、ITK 或 makesense 檔案')).toBeVisible({ timeout: 30_000 });
  await s.note(`「${P_IMG}」的「檔案與配對」沒有剛才的檔案`, {
    detail: `剛才匯入的檔案只在「${P_IMPORT}」；其他專案（例如「${P_IMG}」）看不到。`,
  });
  await s.finish();
});
