import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { PROJECT, SMOKE, writeSubs, type Sub } from './demo-hcc-common';
import { useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { DATA } from './demo-hcc-common';
import { flat, uploadPanel } from './img-common';
import { startScenario } from './kit';

// 演示 06　自動影像標注與人工確認（B-03）：md01 批次送 3 位病人 → 每張「待確認」→ 開一張修邊緣、確認 → 器官顯示只看肝臟
// → 換下一張直接修（G3-14：接著改那張的草稿，不另開新標註）→ 送不合格序列看四段說明。
// DEMO_SMOKE=1：只送 1 位病人。
export const SUBS: Sub[] = [
  { zh: '手動標註 20 位病人很花時間，改用自動影像標注一次處理。', en: 'Annotating 20 patients by hand takes time, so we use auto image annotation in batch.' },
  { zh: '送出後可以離開頁面，處理完成會通知。', en: 'You can leave the page after submitting; you will be notified when it finishes.' },
  { zh: '自動結果先存成草稿，必須由醫師確認才算數。', en: 'Auto results are saved as drafts and count only after a doctor confirms them.' },
  { zh: '醫師可以直接修改自動結果，再按確認。', en: 'Doctors can edit the automatic result and then confirm it.' },
  { zh: '可以只顯示需要的器官，畫面更清楚。', en: 'Show only the organs you need for a cleaner view.' },
  { zh: '資料格式不符合時，平台用白話說明原因和該怎麼做。', en: 'If the data format is not supported, the platform explains why and what to do.' },
];
writeSubs('06', SUBS);

const REJECT_PID = 'SYN-42-1020';
const REJECT_ACC = 'ACC1020';
const PATIENTS = (process.env.DEMO_AUTOLABEL_PATIENTS || (SMOKE ? 'SYN-42-1001' : 'SYN-42-1001,SYN-42-1002,SYN-42-1003')).split(',');

test('demo-06 自動影像標注與人工確認', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  // 鏡頭外：ra01 把 ACC1020 的專家標註 DICOM-SEG（1 張、Modality SEG）上傳進專案，當「不合格的序列」示範（已在專案就略過）
  {
    const u = await userPage(browser, 'ra01');
    await useProject(u.page, PROJECT);
    await u.page.goto('/data/imaging/import');
    console.log(`[demo-06] 上傳 SEG：${await uploadPanel(u.page.getByRole('form', { name: '從電腦上傳' }), { files: [`${DATA}/專家標註-參考/${REJECT_PID}/SEG0001.dcm`] })}`);
    await u.ctx.close();
  }
  const s = await startScenario(browser, { id: 'demo-06', title: '自動影像標注與人工確認', role: 'md01', manual: '演示影片', project: PROJECT });
  const p = s.page;

  await s.step('按「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點「自動影像標注」分頁', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' }), 'click');
  await s.step('送出方式選「批次」', p.getByRole('group', { name: '送出方式' }).getByLabel(/批次/), 'click');
  const form = p.getByRole('form', { name: '批次自動影像標注' });
  const chosen = form.getByTestId('batch-chosen');
  await expect(chosen).toContainText(/已選 \d+／\d+ 位病人/, { timeout: 60_000 });
  console.log(`[demo-06] 預設：${flat(await chosen.innerText())}；${flat(await form.getByTestId('batch-estimate').innerText())}`);
  const models = await form.locator('#batch-model option').allInnerTexts();
  console.log(`[demo-06] 模型：${models.join(' / ')}`);
  await s.step(SUBS[0].zh, form.getByRole('list', { name: '病人與研究' }), undefined, { zoom: false });
  await s.step('按「全部取消」', form.getByRole('button', { name: '全部取消' }), 'click');
  for (const pid of PATIENTS) {
    await s.step(`勾 ${pid}`, form.getByLabel(new RegExp(`病歷號 ${pid}`)), 'click');
  }
  const pick = models.find((m) => /^segmentation（/.test(m)) ?? models[0];
  await form.locator('#batch-model').selectOption({ label: pick });
  await p.waitForTimeout(1500);
  const est = flat(await form.getByTestId('batch-estimate').innerText());
  console.log(`[demo-06] 送出前：${flat(await chosen.innerText())}；${est}`);
  const warn = form.getByRole('list', { name: '可能無法自動影像標注的序列' });
  if (await warn.count()) console.log(`[demo-06] 送出前警告：${flat(await warn.innerText())}`);
  const submit = form.getByRole('button', { name: /^送出批次（/ });
  await s.step('按「送出批次」', submit, 'click');
  const t0 = Date.now();
  const activeBox = p.getByTestId('batch-active');
  await expect(activeBox).toBeVisible({ timeout: 60_000 });
  await s.step(SUBS[1].zh, activeBox, undefined);
  let last = '';
  await s.wait('等待批次完成', async () => {
    await expect(async () => {
      const t = flat(await activeBox.innerText());
      if (t !== last) {
        last = t;
        console.log(`[demo-06] ${Math.round((Date.now() - t0) / 1000)}s ${t.slice(0, 160)}`);
      }
      expect(t).toMatch(/批次 #\d+：(已完成|已取消|失敗)/);
    }).toPass({ timeout: 50 * 60_000, intervals: [10_000] });
  });
  console.log(`[demo-06] 批次耗時 ${Math.round((Date.now() - t0) / 1000)} 秒：${flat(await activeBox.innerText())}`);

  // 批次紀錄 → 查看
  await s.step('按「查看每張結果」', activeBox.getByRole('button', { name: '查看每張結果' }), 'click');
  const panel = p.getByRole('dialog').last();
  const items = panel.getByRole('table', { name: /每張結果$/ });
  await expect(items).toBeVisible({ timeout: 30_000 });
  console.log(`[demo-06] 每張結果（前段）：${flat(await items.innerText()).slice(0, 500)}`);
  await s.step(SUBS[2].zh, items, undefined, { zoom: false });
  // 開序列中段（肝臟面積大、含腫瘤）的草稿：ACC1001 第 40 張在每張結果第 2 頁
  await s.step('翻到第 2 頁', panel.getByRole('navigation', { name: '每張結果分頁' }).getByRole('button', { name: '第 2 頁' }), 'click');
  const row40 = items.locator('tbody tr', { hasText: /ACC1001\s*第 40 張/ });
  await s.step('開啟 ACC1001 第 40 張的草稿', row40.getByRole('link', { name: /待確認/ }), 'click');
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像與草稿載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 90_000 }), { manual: false });
  console.log(`[demo-06] 工作台：${flat(await p.getByTestId('workbench-status').innerText())}；狀態 ${flat(await p.getByTestId('annotation-state').innerText())}`);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-06-draft.png` });
  const organs = p.getByRole('list', { name: '這張影像的分割標籤' });
  if (await organs.count()) console.log(`[demo-06] 器官：${flat(await organs.innerText())}`);

  // 器官顯示：只看肝臟
  const liver = organs.getByRole('button', { name: /^liver\b|肝/i }).first();
  await s.step(SUBS[4].zh, liver, 'click');
  console.log(`[demo-06] ${flat(await p.getByTestId('organ-filter-state').innerText())}`);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-06-liver-only.png` });

  // 修邊緣（用 liver 類別塗一筆）再確認
  const label = (await liver.innerText()).split(/\s/)[0];
  await s.step(`類別選 ${label}`, p.getByRole('combobox', { name: '標籤' }), { fill: label });
  await p.keyboard.press('Escape').catch(() => undefined);
  const brushBtn = p.getByRole('button', { name: '筆刷', exact: true });
  if ((await brushBtn.getAttribute('aria-pressed')) !== 'true') await brushBtn.click();
  const box = (await vp.locator('canvas').first().boundingBox())!;
  await s.wait(SUBS[3].zh, async () => {
    await p.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.45);
    await p.mouse.down();
    await p.mouse.move(box.x + box.width * 0.33, box.y + box.height * 0.5, { steps: 12 });
    await p.mouse.up();
  });
  await s.step('按「只儲存」（修改後即確認）', p.getByTestId('workbench-actions').getByRole('button', { name: '只儲存', exact: true }), 'click');
  await p.waitForTimeout(2000);
  console.log(`[demo-06] 儲存後：${flat(await p.getByTestId('workbench-status').innerText())}；狀態 ${flat(await p.getByTestId('annotation-state').innerText())}`);

  // G3-14：換到下一張（也有待確認的草稿）直接塗抹 → 接著改那張的草稿，存檔仍是「自動影像標注・已確認」，不會另開一筆手動標註
  await s.step('按「下一張」', p.getByRole('button', { name: '下一張', exact: true }), 'click');
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  console.log(`[demo-06] 下一張：${flat(await p.getByTestId('workbench-status').innerText())}`);
  // 換張後標籤欄可能被清空；沿用剛才的類別（鏡頭外補上，不加字幕）
  const labelBox = p.getByRole('combobox', { name: '標籤' });
  if (!(await labelBox.inputValue()).trim()) await labelBox.fill(label);
  if ((await brushBtn.getAttribute('aria-pressed')) !== 'true') await brushBtn.click();
  const box2 = (await vp.locator('canvas').first().boundingBox())!;
  await s.wait('直接修這張的自動結果', async () => {
    // 這張同一位置可能本來就是 liver（塗了沒變化、不能存）：畫長一點，跨過肝臟邊緣
    await p.mouse.move(box2.x + box2.width * 0.15, box2.y + box2.height * 0.4);
    await p.mouse.down();
    await p.mouse.move(box2.x + box2.width * 0.5, box2.y + box2.height * 0.55, { steps: 30 });
    await p.mouse.up();
  });
  console.log(`[demo-06] 下一張塗抹後：${flat(await p.getByTestId('workbench-status').innerText())}`);
  await s.step('按「只儲存」', p.getByTestId('workbench-actions').getByRole('button', { name: '只儲存', exact: true }), 'click');
  await p.waitForTimeout(2000);
  console.log(`[demo-06] 下一張儲存後：${flat(await p.getByTestId('workbench-status').innerText())}；狀態 ${flat(await p.getByTestId('annotation-state').innerText())}`);
  // 更新的是原本的草稿（版本 2），不是新的一筆（版本 1）
  await expect(p.getByTestId('workbench-status')).toContainText(/已儲存分割標註 #\d+（.*版本 [2-9]/);

  // 不合格序列：單張模式選 ACC1020 的 SEG 序列
  await s.step('回「自動影像標注」', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' }).or(sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true })).first(), 'click');
  const navTab = p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' });
  if (!/\/labeling\/auto/.test(p.url())) await navTab.click();
  await s.step('送出方式選「單張」', p.getByRole('group', { name: '送出方式' }).getByLabel('單張'), 'click');
  const one = p.getByRole('form', { name: '送出自動影像標注' });
  const study = one.getByLabel('研究', { exact: true });
  await expect(study).toBeEnabled({ timeout: 30_000 });
  const sopt = (await study.locator('option').allInnerTexts()).find((t) => t.startsWith(REJECT_ACC))!;
  await s.step(`研究選 ${REJECT_ACC}`, study, { select: { label: sopt } });
  const series = one.getByLabel('序列', { exact: true });
  // 換研究後序列清單要重新從 DICOMweb 讀；等 SEG 選項出現（最多 60 秒），沒有就略過不合格示範
  await expect(series.locator('option', { hasText: /^\s*SEG/ })).toBeAttached({ timeout: 60_000 }).catch(() => undefined);
  const seg = (await series.locator('option').allInnerTexts()).find((t) => /^SEG/.test(t));
  if (seg) {
    await s.step('序列選 SEG（不是 CT）', series, { select: { label: seg } });
    // 選到不適用的序列時，畫面直接說明原因，送出鈕停用（不必送出才被擋）
    const why = one.getByRole('status').filter({ hasText: '這份資料格式不允許' });
    await expect(why).toBeVisible({ timeout: 120_000 });
    await expect(one.getByRole('button', { name: '送出自動影像標注' })).toBeDisabled();
    await s.step('「送出自動影像標注」不能按', one.getByRole('button', { name: '送出自動影像標注' }), undefined);
    console.log(`[demo-06] 拒絕說明：${flat(await why.innerText())}`);
    await s.step(SUBS[5].zh, why, undefined);
  } else console.log('[demo-06] ACC1020 沒有 SEG 序列，略過不合格示範');
  await s.finish();
});
