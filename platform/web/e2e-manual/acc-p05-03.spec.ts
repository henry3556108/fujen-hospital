import { expect, test, type Locator, type Page } from '@playwright/test';
import { MANUAL, P_IMG, flat, openWorkbench } from './acc-common-B';
import { startScenario } from './kit';
import { IMPORT_DIR, prep } from './acc-common-A2R6';

// 五-3（md01）：在 ZZB0001 第 3 張（合成病灶）做三種標註：影像分類、物件偵測（滑鼠拖曳畫框）、影像分割（筆刷塗抹），各自儲存。
async function imgPoint(vp: Locator, fx: number, fy: number) {
  const c = vp.locator('canvas').last();
  const b = (await c.boundingBox())!;
  const side = Math.min(b.width, b.height);
  const x0 = b.x + (b.width - side) / 2;
  const y0 = b.y + (b.height - side) / 2;
  return { x: x0 + side * fx, y: y0 + side * fy };
}
async function drag(p: Page, vp: Locator, a: [number, number], z: [number, number], steps = 10) {
  const s = await imgPoint(vp, ...a);
  const e = await imgPoint(vp, ...z);
  await p.mouse.move(s.x, s.y);
  await p.mouse.down();
  await p.mouse.move(e.x, e.y, { steps });
  await p.mouse.up();
}

test('P05-03 分類、物件偵測、影像分割標註', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P05-03', title: '影像分類、物件偵測與影像分割標註', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  prep(s, 'md01', P_IMG, [
    '本節用的影像是研究 **ZZB0001**（合成胸部 DICOM，6 張，第 3 張有合成病灶）。範例檔（隨手冊交付）：`範例檔/五-3/ZZB0001/`。',
    IMPORT_DIR('範例檔/五-3/ZZB0001', '這個研究'),
  ]);
  const vp = await openWorkbench(s, 'ZZB0001');
  const status = p.getByTestId('workbench-status');
  const panel = p.getByRole('region', { name: '標註' });
  const kinds = p.getByRole('group', { name: '標註種類' });
  const label = p.getByRole('combobox', { name: '標籤' });
  const saveOnly = p.getByTestId('workbench-actions').getByRole('button', { name: '只儲存' });
  const list = p.getByRole('table', { name: '標註清單' });
  // 鏡頭外：清掉先前執行在 ZZB0001（自建合成資料）留下的標註，讓清單只剩本次三筆
  for (;;) {
    const del = list.getByRole('button', { name: /^刪除標註 #/ }).first();
    if (!(await del.count())) break;
    const name = (await del.getAttribute('aria-label')) ?? '';
    await del.click();
    await p.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click();
    await expect(status).toContainText(`已刪除標註 #${name.replace(/\D/g, '')}`, { timeout: 15_000 });
    console.log(`[P05-03] 鏡頭外刪除 ${name}`);
  }

  // 到第 3 張
  await s.step('在左側「影像序列」點第 3 張', p.getByRole('button', { name: /第 3 張|^3$/ }).first(), 'click');
  await expect(p.getByText('目前影像：第 3 / 6 張')).toBeVisible({ timeout: 15_000 });

  // 分類
  await s.step('右側上方的分頁按「分類」', kinds.getByRole('button', { name: '分類', exact: true }), 'click');
  await s.step('「標註類別」輸入 abnormal', label, { fill: 'abnormal' });
  await s.step('「標註對象」選「整個研究」', panel.getByRole('radio', { name: '整個研究' }), 'click');
  await s.step('按「只儲存」', saveOnly, 'click');
  await expect(status).toContainText('已儲存', { timeout: 15_000 });
  console.log(`[P05-03] 分類：${flat(await status.innerText())}`);
  await s.step('上方顯示已儲存', status, undefined);

  // 物件偵測
  await s.step('右側上方的分頁按「物件偵測」', kinds.getByRole('button', { name: '物件偵測', exact: true }), 'click');
  await s.step('「標註類別」輸入 nodule', label, { fill: 'nodule' });
  await s.step('在工具列按「圈選」', p.getByRole('toolbar', { name: '檢視工具列' }).getByRole('button', { name: '圈選' }), 'click');
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await drag(p, vp, [0.2, 0.32], [0.36, 0.5]);
  await expect(status).toContainText('新增框', { timeout: 10_000 });
  console.log(`[P05-03] 偵測：${flat(await status.innerText())}`);
  const drafts = panel.getByRole('list', { name: '草稿中的框' });
  const boxText = flat(await drafts.innerText());
  console.log(`[P05-03] 草稿中的框：${boxText}`);
  await s.step('在病灶周圍按住滑鼠拖曳畫框', vp, undefined, { zoom: false, detail: `放開滑鼠後，框的座標列在右側輸入框下方（本例 ${boxText.replace(/\s*刪除\s*$/, '')}，旁邊的「刪除」可移除這個框）；也可以在 x1、y1、x2、y2 填座標再按「新增框」。` });
  await s.step('右側列出這個框的類別與座標', drafts, undefined);
  await s.step('按「只儲存」', saveOnly, 'click');
  await expect(status).toContainText('已儲存', { timeout: 15_000 });
  await s.step('上方顯示已儲存，影像上保留框', vp, undefined, { zoom: false });

  // 影像分割
  await s.step('右側上方的分頁按「影像分割」', kinds.getByRole('button', { name: '影像分割', exact: true }), 'click');
  await s.step('「標註類別」輸入 nodule', label, { fill: 'nodule' });
  const brushBtn = panel.getByRole('button', { name: '筆刷', exact: true });
  await expect(brushBtn).toHaveAttribute('aria-pressed', 'true');
  await s.step('按「影像分割」後「筆刷」已自動選取', brushBtn, undefined);
  const radius = panel.getByLabel('筆刷半徑（像素）');
  if (await radius.count()) {
    await radius.fill('4');
  }
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const y of [0.37, 0.41, 0.45]) await drag(p, vp, [0.23, y], [0.33, y], 12);
  const info = p.getByTestId('mask-info');
  await expect(info).toContainText('已塗', { timeout: 10_000 });
  console.log(`[P05-03] 分割：${flat(await info.innerText())}`);
  await s.step('在病灶上按住滑鼠拖曳塗抹', vp, undefined, { zoom: false, detail: '「筆刷大小」可調整半徑；塗錯可用「橡皮擦」擦掉或按「復原」（Ctrl+Z）。' });
  await s.step('右側顯示已塗的像素數與類別', info, undefined);
  await s.step('按「只儲存」', saveOnly, 'click');
  await expect(status).toContainText('已儲存', { timeout: 15_000 });

  await list.scrollIntoViewIfNeeded();
  await expect(list).toContainText('影像分割');
  console.log(`[P05-03] 標註清單：${flat(await list.innerText()).slice(0, 400)}`);
  await s.step('「標註清單」列出分類、物件偵測、影像分割三筆標註', list, undefined, { zoom: false });
  await s.finish();
});
