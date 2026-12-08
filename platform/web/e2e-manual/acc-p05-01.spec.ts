import { expect, test } from '@playwright/test';
import { MANUAL, P_IMG, flat, openWorkbench } from './acc-common-B';
import { startScenario } from './kit';
import { IMPORT_DIR, prep } from './acc-common-A2R6';

// 五-1（md01）：標註工作台工具列：影像排列（1×1／1×2／2×2）、旋轉、WW/WC 調整與預設器官數值。
test('P05-01 影像排列、旋轉與 WW/WC', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P05-01', title: '標註工具列：影像排列、旋轉與 WW/WC', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  prep(s, 'md01', P_IMG, [
    '本節用的影像是研究 **ZZB0001**（合成胸部 DICOM，6 張）。範例檔（隨手冊交付）：`範例檔/五-1/ZZB0001/`（IM_001.dcm～IM_006.dcm）。',
    IMPORT_DIR('範例檔/五-1/ZZB0001', '這個研究'),
  ]);
  const vp = await openWorkbench(s, 'ZZB0001');
  const toolbar = p.getByRole('toolbar', { name: '檢視工具列' });
  const status = p.getByTestId('workbench-status');
  const grid = p.getByTestId('viewport-grid');
  await s.step('上方是「檢視工具列」', toolbar, undefined, { zoom: false });

  // 排列
  await s.step('排列前：一次顯示 1 張（1×1）', grid, undefined, { zoom: false });
  const more = toolbar.getByRole('button', { name: /更多工具/ });
  await s.step('按工具列右邊的「更多工具」', more, 'click');
  const menu = p.getByTestId('more-menu');
  await expect(menu).toBeVisible();
  await s.step('「排列」有 1×1、1×2、2×2', menu.getByRole('group', { name: '排列' }), undefined);
  await s.step('按「2×2」', menu.getByRole('button', { name: '2×2', exact: true }), 'click', { detail: '選好排列後「更多工具」面板會自動收起。' });
  await expect(grid).toHaveAttribute('data-layout', '2x2');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(500);
  await s.step('排列後：一次顯示 4 張連續切面（2×2）', grid, undefined, { zoom: false });
  await s.step('再按「更多工具」', more, 'click');
  await s.step('按「1×1」換回一次 1 張', menu.getByRole('button', { name: '1×1', exact: true }), 'click');
  await expect(grid).toHaveAttribute('data-layout', '1x1');

  // 旋轉（選完版面後「更多工具」會自動收起，要再打開）
  await expect(menu).toBeHidden();
  await s.step('再按「更多工具」', more, 'click');
  await expect(menu).toBeVisible();
  await s.step('「旋轉」有向左轉、向右轉 90°', menu.getByRole('group', { name: '旋轉' }), undefined);
  await s.step('按「向右轉 90°」', menu.getByRole('button', { name: '向右轉 90°' }), 'click');
  await expect(status).toContainText('旋轉 90 度');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(500);
  console.log(`[P05-01] ${flat(await status.innerText())}`);
  await s.step('影像轉了 90 度，下方寫「旋轉 90 度」', vp, undefined, { zoom: false });
  await s.step('再按「更多工具」', more, 'click');
  await s.step('按「向左轉 90°」轉回原方向', menu.getByRole('button', { name: '向左轉 90°' }), 'click');
  await expect(status).toContainText('旋轉 0 度');
  await p.keyboard.press('Escape');

  // WW/WC
  await s.step('在工具列按「WW/WC」', toolbar.getByRole('button', { name: 'WW/WC' }), 'click', {
    detail: 'WW 是窗寬（Window Width）、WC 是窗位（Window Center，也稱 WL）。選了「WW/WC」後，也可以在影像上左右拖曳調 WW、上下拖曳調 WC。',
  });
  const wmenu = p.getByTestId('window-menu');
  await expect(wmenu).toBeVisible();
  await s.step('「預設器官數值」：軟組織、肺、骨、腦、腹部窗', wmenu.getByRole('group', { name: '預設器官數值' }), undefined, {
    detail: '軟組織窗 WW 400／WC 40、肺窗 1500／-600、骨窗 1800／400、腦窗 80／40、腹部窗 350／50。',
  });
  await s.step('按「肺窗」', wmenu.getByRole('button', { name: '肺窗' }), 'click');
  await expect(status).toContainText('WW 1500');
  await s.step('上方顯示「肺窗：WW 1500、WC -600」', status, undefined);
  await s.note('影像改用肺窗顯示');
  await s.step('按「骨窗」', wmenu.getByRole('button', { name: '骨窗' }), 'click');
  await expect(status).toContainText('WW 1800');
  await s.note('影像改用骨窗顯示');
  const ww = wmenu.locator('#ww');
  const wc = wmenu.locator('#wl');
  await s.step('自訂：「WW」輸入 600', ww, { fill: '600' });
  await s.step('「WC」輸入 60', wc, { fill: '60' });
  await s.step('按「套用」', wmenu.getByRole('button', { name: '套用' }), 'click');
  await expect(status).toContainText('WW 600、WC 60');
  console.log(`[P05-01] ${flat(await status.innerText())}`);
  await s.step('上方與影像下方都顯示 WW 600、WC 60', status, undefined);
  await s.finish();
});
