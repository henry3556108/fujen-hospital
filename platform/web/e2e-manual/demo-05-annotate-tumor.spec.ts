import { expect, test, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { PROJECT, writeSubs, type Sub } from './demo-hcc-common';
import { flat } from './img-common';
import { startScenario } from './kit';

// 演示 05　醫師標註腫瘤（B-02）：md01 在 ACC1004 第 42 張（腫瘤最大切面，hcc-tace-seg-tumor-slices.csv）用筆刷塗 tumor，
// 只儲存（版本 1）；再示範分類（HCC）與物件偵測（框腫瘤）。
// 筆畫位置取自專家標註 DICOM-SEG 的 Mass（第 42 張，512×512 像素座標，向內縮 12 像素後每 22 列一筆）。
export const SUBS: Sub[] = [
  { zh: '放射科醫師開始在 CT 上標註腫瘤。', en: 'The radiologist starts annotating tumors on the CT.' },
  { zh: '用筆刷沿著腫瘤塗出範圍，可以調整筆刷大小和標註透明度。', en: 'Paint the tumor region with a brush; brush size and overlay transparency are adjustable.' },
  { zh: '每次儲存都會留下版本，之後可以比較或還原。', en: 'Every save creates a version that can be compared or restored.' },
  { zh: '同一個工作台也能做分類和框選，對應不同的模型種類。', en: 'The same workspace supports classification and bounding boxes for other model types.' },
];
writeSubs('05', SUBS);

const ACC = 'ACC1004';
const SLICE = 42;
/** [y, x 起, x 迄]（影像像素） */
const STROKES: [number, number, number][] = [
  [162, 101, 145], [184, 86, 217], [206, 77, 210], [228, 69, 209], [250, 64, 205], [272, 61, 194], [294, 59, 176], [316, 67, 155], [338, 91, 122],
];
const BOX = [46, 135, 231, 352]; // 腫瘤外框 x1 y1 x2 y2

async function canvasPoint(vp: Locator) {
  const box = (await vp.locator('canvas').first().boundingBox())!;
  return (x: number, y: number) => [box.x + (x / 512) * box.width, box.y + (y / 512) * box.height] as const;
}
async function drag(p: Page, a: readonly [number, number], b: readonly [number, number]) {
  await p.mouse.move(...a, { steps: 4 });
  await p.mouse.down();
  await p.mouse.move(...b, { steps: 14 });
  await p.mouse.up();
}

test('demo-05 醫師標註腫瘤', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'demo-05', title: '醫師標註腫瘤', role: 'md01', manual: '演示影片', project: PROJECT });
  const p = s.page;

  await s.step(SUBS[0].zh, sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step(`搜尋 ${ACC}`, p.locator('#pending-q'), { fill: ACC });
  await p.waitForTimeout(1000);
  await s.step('按「開啟標註」', p.getByRole('button', { name: `開啟 ${ACC} 的標註工作台` }).or(p.getByRole('link', { name: `開啟 ${ACC} 的標註工作台` })).first(), 'click');
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 90_000 }), { manual: false });

  // 影像分割
  await s.step('選「影像分割」', p.getByRole('group', { name: '標註種類' }).getByRole('button', { name: /影像分割/ }), 'click');
  await s.step('類別輸入 tumor', p.getByRole('combobox', { name: '標籤' }), { fill: 'tumor' });
  await p.keyboard.press('Escape').catch(() => undefined);
  await s.step(`切到第 ${SLICE} 張（腫瘤最大的切面）`, p.getByRole('navigation', { name: '影像序列' }).getByRole('button', { name: `切換到第 ${SLICE} 張` }), 'click');
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  console.log(`[demo-05] 狀態：${flat(await p.getByTestId('workbench-status').innerText())}`);
  const brushBtn = p.getByRole('button', { name: '筆刷', exact: true });
  if ((await brushBtn.getAttribute('aria-pressed')) !== 'true') await s.step('按「筆刷」', brushBtn, 'click');
  await s.step('筆刷大小調到 20', p.getByLabel('筆刷半徑（像素）', { exact: true }), { press: 'End' });
  const at = await canvasPoint(vp);
  await s.wait(SUBS[1].zh, async () => {
    for (const [y, x1, x2] of STROKES) await drag(p, at(x1, y), at(x2, y));
  });
  const info = p.getByTestId('mask-info');
  console.log(`[demo-05] ${flat(await info.innerText())}`);
  await s.step('下方顯示塗了多少像素', info, undefined);
  // G3-07：標註透明度滑桿（只影響畫面），調高看清楚底下的腫瘤邊緣，再調回來
  const opacity = p.getByRole('slider', { name: '標註透明度' });
  await s.step('「標註透明度」調到最透明（90%）對照原圖', opacity, { press: 'End' });
  await opacity.fill('40'); // 調回 40%（kit 的 fill 會先清空，range 不接受空值，直接設值）
  await expect(opacity).toHaveValue('40');
  await s.note('標註透明度 40%');
  await s.step('按「只儲存」', p.getByRole('button', { name: '只儲存', exact: true }), 'click');
  const status = p.getByTestId('workbench-status');
  await expect(status).toContainText('已儲存分割標註', { timeout: 30_000 });
  console.log(`[demo-05] ${flat(await status.innerText())}`);
  await s.step(SUBS[2].zh, status, undefined);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-05-seg.png` });

  // 分類 HCC
  await s.step(SUBS[3].zh, p.getByRole('group', { name: '標註種類' }).getByRole('button', { name: /^分類/ }), 'click');
  const whole = p.getByRole('region', { name: '標註' }).getByLabel('整個研究');
  if (await whole.count()) await s.step('標註對象選「整個研究」', whole, 'click');
  await s.step('類別輸入 HCC', p.getByRole('combobox', { name: '標籤' }), { fill: 'HCC' });
  await p.keyboard.press('Escape').catch(() => undefined);
  await s.step('按「只儲存」（分類）', p.getByRole('button', { name: '只儲存', exact: true }), 'click');
  await expect(status).toContainText(/已儲存|已更新/, { timeout: 30_000 });
  console.log(`[demo-05] 分類：${flat(await status.innerText())}`);

  // 物件偵測：框腫瘤
  await s.step('選「物件偵測」', p.getByRole('group', { name: '標註種類' }).getByRole('button', { name: /物件偵測/ }), 'click');
  await s.step('類別輸入 tumor（偵測）', p.getByRole('combobox', { name: '標籤' }), { fill: 'tumor' });
  await p.keyboard.press('Escape').catch(() => undefined);
  const at2 = await canvasPoint(vp);
  await s.wait('在腫瘤外圍拖曳畫框', () => drag(p, at2(BOX[0], BOX[1]), at2(BOX[2], BOX[3])));
  await s.step('按「只儲存」（偵測）', p.getByRole('button', { name: '只儲存', exact: true }), 'click');
  await expect(status).toContainText('已儲存偵測標註', { timeout: 30_000 });
  console.log(`[demo-05] 偵測：${flat(await status.innerText())}`);
  await s.note('分割、分類、偵測三種標註都存好了');
  const list = p.getByRole('table', { name: '標註清單' });
  if (await list.count()) console.log(`[demo-05] 標註清單：${flat(await list.innerText()).slice(0, 400)}`);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-05-end.png` });
  await s.finish();
});
