import fs from 'node:fs';
import path from 'node:path';
import { expect, request as pwRequest, test, type Locator } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { ROOT, startScenario } from './kit';
import { CHANCE, CLINICAL_CSV, PROJECT, SHARE_TITLE, TARGET, testPatientsCsv, writeSubs, type Sub } from './demo-clinical-common';

// 演示影片 09 分享模型給臨床同事與推論（B-06）—— 結構式模型部分（影像分割推論另由其他段落做）：
//   pi01：07 的模型 → 部署並設定權限（顯示名稱「肝癌死亡風險預測」、授權 md01）→ 推論分頁填一位病人試用預測
//   md01：模型部署與推論服務 → 打開模型 → 推論 → 上傳 5 位測試病人 CSV → 「5 位中預測對 N 位」→ 下載
//         （07 依 split 欄切分，SYN-42-1021～1025 沒參與訓練，是真正的新病人；機率欄寫「兩年內死亡機率」、影響因素寫中文欄名）
//   ca01：模型部署 →「給資訊人員：程式呼叫方式」看端點 → API 存取權杖申請權杖 → curl 呼叫（終端機面板）→ 刪除權杖
// 接在 07 之後（訓練編號讀 <MANUAL_ROOT>/demo-07-run.txt）。
//   SHARE_USERS：授權帳號（做法 B 預設「md01, ca01」：ca01 也要能用程式呼叫推論，只授權 md01 時 ca01 會被擋 403，見 G2-13）
//   權杖只在記憶體中使用，終端機面板只顯示前 8 碼；結束時鏡頭外刪除。

const SHARE_USERS = process.env.SHARE_USERS || 'md01, ca01';
const TOKEN_NAME = 'demo-09-模型呼叫';
// DEMO_MD／DEMO_CA：md01、ca01 登不進去時暫時代換的帳號（smoke 用）
const CA = process.env.DEMO_CA || 'ca01';

export const SUBS: Sub[] = [
  { zh: '王醫師把模型分享給臨床的同事使用。', en: 'Dr. Wang shares the model with clinical colleagues.' },
  { zh: '輸入一位病人的資料，就看到兩年內死亡機率和主要影響因素。', en: "Enter one patient's data to see the 2-year death probability and key factors." },
  { zh: '臨床醫師一次預測 5 位沒參與訓練的測試病人，每位都附兩年內死亡機率。', en: 'The clinician predicts 5 held-out test patients at once, each with a 2-year death probability.' },
  { zh: '有實際結果時，平台自動對照、算出預測對了幾位。', en: 'When actual outcomes exist, the platform checks them and counts correct predictions.' },
  { zh: '資訊人員也可以用 API，把模型接到其他系統。', en: 'IT staff can call the model through an API from other systems.' },
];
const C = SUBS.map((x) => x.zh);
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

/** 臨床資料.csv 某位病人的原始欄位（不含 Target、病歷號以外的識別欄） */
function patientRow(id: string) {
  const lines = fs.readFileSync(CLINICAL_CSV, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const parse = (l: string) => {
    const out: string[] = [];
    let cur = '';
    let q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if (ch === ',' && !q) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const head = parse(lines[0]);
  const row = parse(lines.find((l) => l.startsWith(`${id},`))!);
  return Object.fromEntries(head.map((h, i) => [h, row[i]]));
}

test('demo-09 分享模型給臨床同事與推論（結構式）', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  writeSubs('09', SUBS);
  const runId = fs.readFileSync(path.join(ROOT, 'demo-07-run.txt'), 'utf8').trim();
  const testCsv = testPatientsCsv(path.join(ROOT, 'data'));
  const facts: string[] = [];
  const log = (t: string) => { facts.push(t); console.log(`[demo-09] ${t}`); };
  log(`模型：訓練 #${runId}`);
  const s = await startScenario(browser, { id: 'demo-09', title: '分享模型給臨床同事與推論', role: 'pi01', manual: '演示影片', project: PROJECT });
  const p = s.page;
  /** 鏡頭外：刪掉目前帳號名為 TOKEN_NAME 的權杖（需在 API 存取權杖頁） */
  const deleteTokens = async () => {
    const table = p.getByRole('table', { name: '我的權杖' });
    await expect(table.or(p.getByText(/還沒有|沒有任何權杖/).first())).toBeVisible({ timeout: 30_000 }).catch(() => undefined);
    for (let i = 0; i < 5; i++) {
      const del = table.getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}`, exact: true });
      if (!(await del.count())) break;
      await del.first().click();
      await p.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click();
      await expect(del).toHaveCount(Math.max(0, (await del.count()) - 1), { timeout: 15_000 }).catch(() => undefined);
      await p.waitForTimeout(800);
    }
  };

  // 鏡頭外：停掉上一輪同名的部署
  await p.goto(`/models/${runId}/share`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  for (let i = 0; i < 3; i++) {
    const stop = p.getByRole('button', { name: `停止部署「${SHARE_TITLE}」` });
    if (!(await stop.count())) break;
    await stop.first().click();
    await p.getByRole('dialog').getByRole('button', { name: /停止部署|確認/ }).last().click();
    await expect(stop).toHaveCount(i === 0 ? 0 : 0, { timeout: 30_000 }).catch(() => undefined);
  }
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  // ── pi01：分享 ──
  await s.step(C[0], sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const modelLink = p.locator('main').getByRole('link', { name: new RegExp(`肝癌死亡風險預測|#${runId}`) }).first();
  await expect(modelLink).toBeVisible({ timeout: 30_000 });
  log(`模型清單連結文字：${flat(await modelLink.innerText())}`);
  await s.step(C[0], modelLink, 'click');
  const shareLink = p.getByRole('link', { name: '部署並設定權限' }).or(p.getByRole('link', { name: '模型部署', exact: true })).first();
  await s.step(C[0], shareLink, 'click');
  const form = p.getByRole('form', { name: '部署並設定權限' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await s.step(C[0], form.locator('#dep-title'), { fill: SHARE_TITLE });
  await s.step(C[0], form.locator('#dep-users'), { fill: SHARE_USERS });
  await p.keyboard.press('Escape').catch(() => undefined);
  await s.step(C[0], form.getByRole('button', { name: '部署並設定權限' }), 'click');
  const deployed = p.getByRole('table', { name: '已部署的模型' }).getByRole('row').filter({ hasText: SHARE_TITLE });
  await expect(deployed).toBeVisible({ timeout: 60_000 });
  log(`已部署：${flat(await deployed.innerText())}`);
  await s.step(C[0], deployed, undefined);

  // 試用預測：推論分頁「一位病人」
  const tabs = p.locator('main').getByRole('link', { name: '推論', exact: true }).or(p.locator('main').getByRole('tab', { name: '推論', exact: true })).first();
  await s.step(C[1], tabs, 'click');
  const one = p.getByRole('form', { name: '一位病人' });
  await expect(one).toBeVisible({ timeout: 30_000 });
  const pt = patientRow('SYN-42-1024');
  const fields: string[] = [];
  // 表單只列模型用到的原始欄位（G4B-06）；標籤可能是中文名稱（「年齡（age）」），欄名從 id（try-<欄名>）取
  const columnOf = async (el: Locator) => ((await el.getAttribute('id')) ?? '').replace(/^try-/, '');
  for (const input of await one.getByRole('spinbutton').all()) {
    const name = await columnOf(input);
    fields.push(name);
    if (name in pt && pt[name] !== '' && pt[name] !== 'NA') await s.step(C[1], input, { fill: pt[name] });
  }
  for (const sel of await one.getByRole('combobox').all()) {
    const name = await columnOf(sel);
    fields.push(`${name}(選單)`);
    const options = await sel.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    if (name in pt && options.includes(pt[name])) await s.step(C[1], sel, { select: pt[name] });
  }
  log(`一位病人表單欄位：${fields.join('、')}；填 SYN-42-1024 的值`);
  await s.step(C[1], one.getByRole('button', { name: '預測', exact: true }), 'click');
  const oneResult = one.getByRole('status').filter({ hasText: '預測結果' });
  await s.wait(C[1], () => expect(oneResult).toBeVisible({ timeout: 60_000 }), { manual: false });
  log(`一位病人結果：${flat(await oneResult.innerText()).slice(0, 500)}`);
  await s.step(C[1], oneResult, undefined);

  // ── md01：多位病人 ──
  await s.switchUser(process.env.DEMO_MD || 'md01', PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step(C[2], sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const mdLink = p.locator('main').getByRole('link', { name: new RegExp(SHARE_TITLE) }).first();
  await expect(mdLink).toBeVisible({ timeout: 30_000 });
  log(`md01 看到的模型列：${flat(await p.locator('main').getByRole('row').filter({ has: mdLink }).first().innerText().catch(() => mdLink.innerText()))}`);
  await s.step(C[2], mdLink, 'click');
  const mdTab = p.locator('main').getByRole('link', { name: '推論', exact: true }).or(p.locator('main').getByRole('tab', { name: '推論', exact: true })).first();
  await expect(mdTab).toBeVisible({ timeout: 30_000 });
  await s.step(C[2], mdTab, 'click');
  const up = p.getByRole('form', { name: '上傳 CSV 推論' });
  await expect(up).toBeVisible({ timeout: 30_000 });
  await s.step(C[2], up.getByRole('button', { name: '選擇檔案' }), { upload: testCsv });
  await s.step(C[2], up.getByRole('button', { name: '上傳並推論' }), 'click');
  const res = p.getByRole('region', { name: /^預測結果 #\d+（5 筆）/ });
  await s.wait(C[2], () => expect(res).toBeVisible({ timeout: 180_000 }), { manual: false });
  log(`多位病人結果：${flat(await res.innerText()).slice(0, 1200)}`);
  // 先強調「死亡機率（%）」欄與「主要影響因素」欄（字幕 C[2]：每位都附死亡機率），再講「預測對幾位」（C[3]），字幕順序才不會來回跳。
  const probHead = res.getByRole('columnheader', { name: new RegExp(`^${CHANCE}$|的機率`) }).first();
  if (await probHead.count()) {
    log(`批次機率欄表頭：${flat(await probHead.innerText())}`);
    await s.step(C[2], probHead, undefined);
  } else log('批次結果表沒有機率欄（需平台修正）');
  const factorHead = res.getByRole('columnheader', { name: '主要影響因素' }).first();
  if (await factorHead.count()) {
    const firstFactor = res.getByRole('row').nth(1).getByRole('cell').nth(await factorHead.evaluate((th) => Array.from(th.parentElement!.children).indexOf(th))).innerText().catch(() => '');
    log(`主要影響因素（第一列）：${flat(await firstFactor)}`);
  }
  const correct = res.getByText(/位中預測對/);
  if (await correct.count()) await s.step(C[3], correct.first(), undefined);
  else log('沒有「位中預測對」摘要');
  await s.step(C[3], res.getByRole('table', { name: '預測結果' }), undefined, { zoom: false });
  await s.step(C[3], res.getByRole('button', { name: '下載推論結果' }), undefined);

  // ── ca01：程式呼叫 ──
  await s.switchUser(CA, PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step(C[4], sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step(C[4], p.locator('main').getByRole('link', { name: new RegExp(SHARE_TITLE) }).first(), 'click');
  await s.step(C[4], p.locator('main').getByRole('link', { name: '模型部署', exact: true }).first(), 'click');
  const it = p.getByTestId('it-details');
  await expect(it).toBeVisible({ timeout: 30_000 });
  await s.step(C[4], it.locator('summary'), 'click');
  const endpointCell = it.getByRole('table', { name: '程式呼叫端點' }).locator('code').filter({ hasText: /^POST / }).first();
  const endpoint = (await endpointCell.innerText()).replace(/^POST\s+/, '').trim();
  log(`端點：${endpoint}`);
  await s.step(C[4], endpointCell, undefined);
  const example = it.locator('pre').first();
  log(`curl 範例：${flat(await example.innerText()).slice(0, 600)}`);

  // 申請權杖
  await s.step(C[4], p.getByRole('button', { name: new RegExp(CA) }).first(), 'click');
  await s.step(C[4], p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  const tf = p.getByRole('form', { name: '申請新權杖' });
  await expect(tf).toBeVisible({ timeout: 30_000 });
  await deleteTokens(); // 上一輪留下的（鏡頭外）
  await s.step(C[4], tf.getByLabel('專案'), { select: { label: PROJECT } });
  await s.step(C[4], tf.getByLabel('名稱（必填）'), { fill: TOKEN_NAME });
  const scope = tf.getByRole('group', { name: '權限範圍' });
  log(`權限範圍選項：${flat(await scope.innerText()).slice(0, 300)}`);
  const roleScope = scope.getByRole('radio', { name: /同我在專案的角色/ });
  if (await roleScope.count()) await s.step(C[4], roleScope, 'click');
  await s.step(C[4], tf.getByRole('button', { name: '產生權杖' }), 'click');
  const tokenBlock = p.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await expect(tokenBlock).toBeVisible();
  const raw = (await tokenBlock.locator('.ui-code__text').innerText()).trim();

  // curl 呼叫（真的呼叫 Gateway；畫面只顯示權杖前 8 碼）
  const gateway = (process.env.GATEWAY || process.env.WEB_URL || '').replace(/\/$/, '');
  const api = await pwRequest.newContext({ ignoreHTTPSErrors: true });
  const pt2 = patientRow('SYN-42-1022');
  delete pt2[TARGET];
  const body = { rows: [pt2] };
  const r = await api.post(`${gateway}${endpoint}`, { headers: { Authorization: `Bearer ${raw}` }, data: body });
  const text = await r.text();
  log(`curl 結果：HTTP ${r.status()} ${text.slice(0, 600)}`);
  await s.terminal(C[4], '終端機：資訊室的系統', [
    { cmd: `export TOKEN=${raw.slice(0, 8)}…` },
    { cmd: `curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" ${gateway}${endpoint} -d @SYN-42-1022.json` },
    { out: text.length > 300 ? `${text.slice(0, 300)}…` : text, mark: true },
  ], { hold: 4200 });
  await p.getByRole('button', { name: '我已複製，關閉' }).click(); // 不截圖：畫面上有完整權杖

  // 鏡頭外：刪掉權杖
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await deleteTokens();
  log(`權杖刪除後剩 ${await p.getByRole('table', { name: '我的權杖' }).getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}`, exact: true }).count()} 筆`);

  await s.finish();
});
