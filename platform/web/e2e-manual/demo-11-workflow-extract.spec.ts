import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { expect, test } from '@playwright/test';
import { ROOT, startScenario } from './kit';
import { apiAs, llmTabLink, sideLink } from './llm-common';
import { CLINICAL_CSV, LLM_DATA, PROJECT, cleanup, ensureProject, llmBaseFor, setGenerationParams, writeSubs, type Sub } from './demo-llm-common';
import { sideNav } from '../e2e-acceptance/helpers';

// 演示影片 11　工作流：病歷自動轉成研究資料（B-08）：pi01、ca01、ra01。
// pi01：Wiki 寫欄位定義 → 開「病歷收案抽取」工作流（input 帶入版）→ 跑 SYN-42-1001（通過）與 SYN-42-1007（需確認）。
// ca01：用 API 權杖一次跑完 25 位，輸出 CSV（預期 3 位需確認＋2 位缺值，其餘 20 位通過）。
// ra01：開 CSV、看需確認／缺值的病人（修正後接回第 4 支的存活分析）。
// 用 G4 自己的 smoke 專案與模擬資料；不用知識庫版工作流（向量檢索找單一病人不可靠），用 input 帶入版。
const WIKI_TITLE = 'TACE 研究欄位定義';
const WIKI_PATH = 'tace/fields';
const FLOW = '病歷收案抽取';
const TOKEN_NAME = 'demo-11-收案抽取';
const INPUT_DIR = path.join(LLM_DATA, '工作流輸入');
const RECORDS_DIR = path.join(LLM_DATA, '病歷');
const BATCH = path.join(LLM_DATA, 'batch_extract.py');

export const SUBS: Sub[] = [
  { zh: '先把團隊共同的欄位定義寫在 Wiki，每個人抄資料的標準才會一致。', en: "The team's field definitions live in the Wiki so everyone extracts data the same way." },
  { zh: '把收案步驟串成工作流：讀病歷、照定義抽欄位、檢查缺漏、比對既有資料。', en: 'The intake steps become a workflow: read, extract by definition, check gaps, compare.' },
  { zh: '輸入一位病人的病歷和臨床資料那一列，執行工作流。', en: "Enter one patient's record and clinical-table row, then run the workflow." },
  { zh: '每個步驟的輸入和輸出都看得到，哪一步出錯一目了然。', en: "Every step's input and output is visible, so problems are easy to find." },
  { zh: '抽出來的每個值都附上病歷原文，方便確認。', en: 'Each extracted value comes with the original text for checking.' },
  { zh: '數值互相矛盾時，工作流會標出「需確認」，請人確認。', en: 'When values contradict each other, the workflow flags them for review.' },
  { zh: '工程師用 API 權杖一次處理全部 25 位病人，不用一位一位按。', en: 'IT staff run all 25 patients at once through the API, no clicking one by one.' },
  { zh: '25 位中 3 位需確認、2 位缺值，其餘 20 位自動通過。', en: 'Of 25 patients, 3 need review and 2 have missing values; the other 20 pass automatically.' },
  { zh: '研究助理只要人工看這幾位，修正後接回存活分析。', en: 'The research assistant only reviews these few, then feeds corrections back into survival analysis.' },
];
const C = SUBS.map((x) => x.zh);
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

test('demo-11 工作流：病歷自動轉成研究資料', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  writeSubs('11', SUBS);
  const facts: string[] = [];
  const log = (t: string) => { facts.push(t); console.log(`[demo-11] ${t}`); };

  // ── 鏡頭外前置（admin01）：建專案、成員、清掉上次 Wiki 頁與工作流 ──
  const admin = await apiAs(browser, 'admin01');
  let pid = 0;
  try {
    pid = await ensureProject(admin);
    log(`G4 smoke 專案 #${pid}`);
    await cleanup(admin, pid, { wiki: [WIKI_PATH], workflows: [FLOW] });
  } finally {
    await admin.close();
  }
  await setGenerationParams(browser, 'pi01', pid, { temperature: 0, max_new_tokens: 2048 });
  await setGenerationParams(browser, 'ca01', pid, { temperature: 0, max_new_tokens: 2048 });

  const s = await startScenario(browser, { id: 'demo-11', title: '工作流：病歷自動轉成研究資料', role: 'pi01', manual: 'demo', project: PROJECT });
  const p = s.page;
  s.section('目的', '把收案抽取做成可重複的流程：先在 Wiki 寫欄位定義，再用工作流從病歷抽出研究欄位（每個值附原文出處）、檢查缺漏、和臨床資料表比對，標出「需確認」與「缺值」的病人；工程師用 API 一次跑完 25 位，研究助理只需人工看少數幾位。病歷為模擬資料。');
  s.section('開始前準備', '- 帳號在專案有 Coding 權限。\n- 25 位病人的模擬病歷與臨床資料表；每位的工作流輸入（病歷號、病歷全文、臨床資料那一列）。\n- 工作流用 input 帶入版（不用知識庫版，向量檢索找單一病人不可靠）。');

  // 1. Wiki 欄位定義
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Wiki 知識庫」', llmTabLink(p, 'Wiki 知識庫'), 'click');
  await s.step('按「＋ 新增頁面」', p.getByRole('button', { name: '＋ 新增頁面' }), 'click');
  const wikiForm = p.getByRole('form', { name: '新增頁面' });
  await s.step(`「標題」輸入 ${WIKI_TITLE}`, wikiForm.getByLabel('標題', { exact: true }), { fill: WIKI_TITLE });
  await s.step(`「頁面路徑」輸入 ${WIKI_PATH}`, wikiForm.getByLabel('頁面路徑', { exact: true }), { fill: WIKI_PATH });
  const wikiMd = fs.readFileSync(path.join(LLM_DATA, 'wiki', 'TACE研究欄位定義.md'), 'utf8');
  await s.step(C[0], wikiForm.getByLabel('內容（Markdown）', { exact: true }), { fill: wikiMd }, { detail: '欄位代號、取值與判定方式；LLM 工作流與研究助理抄錄都依這一頁。' });
  await s.step('按「儲存文件」', wikiForm.getByRole('button', { name: '儲存文件' }), 'click');
  await expect(p.getByRole('form', { name: '編輯頁面' }).getByRole('status').filter({ hasText: '已儲存' })).toBeVisible({ timeout: 60_000 });

  // 鏡頭外：用實際 Wiki 頁 id 建立工作流（input 帶入版）
  const pi = await apiAs(browser, 'pi01');
  let wid = 0;
  try {
    const pageId = (await pi.get<{ id: number; path: string }[]>(`${llmBaseFor(pid)}/wiki/pages`)).find((x) => x.path === WIKI_PATH)!.id;
    log(`Wiki 頁「${WIKI_TITLE}」id=${pageId}`);
    const def = JSON.parse(fs.readFileSync(path.join(LLM_DATA, '工作流', '病歷收案抽取.json'), 'utf8'));
    for (const node of def.definition.nodes) if (node.id === 'field_def' && node.type === 'wiki') node.page_id = pageId;
    const r = await pi.call<{ id: number }>('POST', `${llmBaseFor(pid)}/workflows`, def);
    if (r.status >= 300) throw new Error(`建立工作流失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    wid = r.body.id;
    log(`工作流「${FLOW}」id=${wid}（field_def.page_id=${pageId}）`);
  } finally {
    await pi.close();
  }

  // 2. 開工作流、看節點
  await s.step('按上方分頁「LangGraph 工作流」', llmTabLink(p, 'LangGraph 工作流'), 'click');
  await s.step(C[1], p.getByRole('list', { name: '工作流列表' }).getByRole('button', { name: new RegExp(FLOW) }), 'click');
  await expect(p.getByRole('form', { name: '流程設定' })).toBeVisible({ timeout: 30_000 });
  const chart = p.getByRole('list', { name: '節點流程圖' });
  if (await chart.count()) await s.step('中間「流程預覽」顯示節點、順序與資料來源', p.locator('.llm-wf__preview'), undefined, { zoom: false });
  const tabs = p.getByRole('tablist', { name: 'LangGraph 工作流分頁' });

  // 3. 跑 SYN-42-1001（通過）
  await runOne(s, p, tabs, 'SYN-42-1001', C[2], C[3], C[4], log, { expectStatus: '通過', expectText: ['BCLC', '1431.8'] });

  // 4. 跑 SYN-42-1007（需確認：分期與腫瘤不符）
  await runOne(s, p, tabs, 'SYN-42-1007', C[2], C[5], C[4], log, { expectStatus: '需確認', expectText: ['BCLC', '需確認'] });

  // 5. ca01：API 權杖一次跑 25 位
  await s.switchUser('ca01', PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const gateway = (process.env.GATEWAY || process.env.WEB_URL || 'https://192.168.1.97').replace(/\/$/, '');
  const only = process.env.DEMO_ONLY; // smoke 可先只跑少數病人；不設＝全部 25 位
  const outCsv = path.join(ROOT, 'demo-11-收案抽取結果.csv');
  const raw = await issueToken(s, p, log);
  let batchOut = '';
  try {
    const args = ['-I', BATCH, '--base', gateway, '--project', String(pid), '--workflow', String(wid),
      '--csv', CLINICAL_CSV, '--records', RECORDS_DIR, '--out', outCsv, '--insecure',
      ...(only ? ['--only', only] : [])];
    await s.wait(C[6], async () => {
      try {
        const { stdout } = await execFileAsync('python3', args, { env: { ...process.env, FJP_TOKEN: raw }, timeout: 55 * 60_000, maxBuffer: 64 * 1024 * 1024 });
        batchOut = stdout.trim();
      } catch (e: unknown) {
        const err = e as { stdout?: string; stderr?: string; message?: string };
        batchOut = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
        log(`batch_extract 失敗：${flat(batchOut).slice(0, 400)}`);
      }
    }, { detail: `ca01 用 API 權杖呼叫工作流執行端點 POST /api/projects/${pid}/llm/workflows/${wid}/runs，逐位跑完輸出 CSV。` });
    const lastLines = batchOut.split('\n').filter(Boolean).slice(-8);
    log(`batch 輸出尾段：${lastLines.join(' / ')}`);
    try { log(`batch 後 GPU 功耗：${execFileSync('nvidia-smi', ['--query-gpu=power.draw', '--format=csv,noheader'], { encoding: 'utf8' }).trim()}`); } catch { /* 略 */ }
    const summaryLine = batchOut.split('\n').find((l) => l.includes('完成') && l.includes('位')) || lastLines[lastLines.length - 1] || '（無輸出）';
    await s.terminal(C[6], '終端機：資訊室的系統', [
      { cmd: 'export FJP_TOKEN=****（API 權杖，鏡頭外，不顯示）' },
      { cmd: `python3 batch_extract.py --base ${gateway} --project ${pid} --workflow ${wid} \\` },
      { out: '  --csv 臨床資料.csv --records 病歷/ --out 收案抽取結果.csv' },
      { out: summaryLine, mark: true },
    ], { hold: 4500 });
  } finally {
    // 鏡頭外：一定要刪掉權杖（即使 batch 失敗）
    await p.reload();
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await deleteTokens(p, log);
  }

  // 6. ra01：看 CSV，需確認／缺值的病人
  await s.switchUser('ra01', PROJECT);
  let csvSummary = '沒有產生 CSV';
  if (fs.existsSync(outCsv)) {
    const rows = fs.readFileSync(outCsv, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
    const head = rows[0].split(',');
    const si = head.indexOf('狀態'); const idi = 0; const ri = head.indexOf('原因');
    const review: string[] = []; const gap: string[] = []; let pass = 0;
    for (const line of rows.slice(1)) {
      const cells = splitCsv(line);
      const st = cells[si] || '';
      if (st === '需確認') review.push(`${cells[idi]}（${flat(cells[ri] || '').slice(0, 40)}）`);
      else if (st === '缺值') gap.push(`${cells[idi]}（${flat(cells[ri] || '').slice(0, 40)}）`);
      else pass++;
    }
    const total = rows.length - 1;
    csvSummary = `需確認 ${review.length} 位、缺值 ${gap.length} 位、通過 ${pass} 位（共 ${total} 位）`;
    log(`CSV：${csvSummary}`);
    log(`需確認：${review.join('；')}`);
    log(`缺值：${gap.join('；')}`);
    // 與 answers.csv 的 expected_status 逐位比對
    const mism = diffExpected(outCsv, log);
    log(mism.length ? `與 answers.csv 不符：${mism.join('；')}` : '與 answers.csv 的 expected_status 全部一致');
    await s.terminal(C[7], '收案抽取結果.csv（研究助理檢視）', [
      { out: `共 ${total} 位：${csvSummary}` },
      ...review.map((r) => ({ out: `需確認　${r}`, mark: true })),
      ...gap.map((g) => ({ out: `缺值　　${g}`, mark: true })),
      { out: `其餘 ${pass} 位：狀態「通過」，欄位與臨床資料表一致` },
    ], { hold: 5000 });
  } else {
    await s.note('未產生 CSV（見 ISSUES）');
  }

  // 7. 接回存活分析（結構式資料集）——本 smoke 專案未建 hcc-clinical 資料集，僅示意入口；完整上傳接回留待整合測試（見 ISSUES）
  const ds = sideNav(p).getByRole('link', { name: /資料集|結構式/ }).first();
  const dsCount = await ds.count();
  log(`ra01 左側「資料集／結構式資料」入口：${dsCount > 0 ? '有' : '無'}（接回存活分析此 smoke 未完整驗證）`);
  if (dsCount > 0) {
    await s.step(C[8], ds, 'click').catch(() => undefined);
    await s.note('確認過的收案資料接回「結構式資料」做存活分析', { detail: '研究助理修正需確認／缺值的病人後，把資料接回第 4 支的資料集做 BCLC 分期存活分析。本 smoke 專案未建 hcc-clinical 資料集，完整上傳接回留待整合測試，見 ISSUES。' });
  } else {
    await s.note(C[8], { detail: '左側沒有「資料集／結構式資料」入口；接回存活分析留待整合測試，見 ISSUES。' });
  }

  s.section('完成後的樣子', `Wiki 有「${WIKI_TITLE}」頁；工作流「${FLOW}」跑 SYN-42-1001 為「通過」、SYN-42-1007 為「需確認」；ca01 用 API 一次跑完 25 位，輸出 CSV（${csvSummary}）；ra01 只需人工看需確認／缺值的病人，修正後接回存活分析。`);
  s.section('與腳本不符（見 ISSUES）', 'SYN-42-1001 的 AFP 實際是 1431.8（腳本寫 245）；SYN-42-1007 實際「4 顆、最大 8.1 cm」（腳本／附錄寫 6.3 cm）；結果是「3 位需確認＋2 位缺值」共 5 位需人工看，不是只有 3 位。');
  await s.finish();
  fs.writeFileSync(path.join(ROOT, 'demo-11-facts.txt'), facts.join('\n') + '\n');
});

/** 在「執行輸入」填某病人的 input JSON，執行，看結果與逐節點輸出 */
async function runOne(
  s: Awaited<ReturnType<typeof startScenario>>, p: import('@playwright/test').Page, tabs: import('@playwright/test').Locator,
  pidStr: string, capInput: string, capResult: string, capEvidence: string, log: (t: string) => void,
  expect_: { expectStatus: string; expectText: string[] },
) {
  const inputJson = fs.readFileSync(path.join(INPUT_DIR, `${pidStr}.json`), 'utf8');
  await s.step('按「執行輸入」分頁', tabs.getByRole('tab', { name: '執行輸入' }), 'click');
  await s.step(`${capInput}（${pidStr}）`, p.getByLabel('執行輸入（JSON）', { exact: true }), { fill: inputJson }, { detail: '欄位：patient_id（病歷號）、record（病歷全文）、clinical_row（臨床資料表那一列）。' });
  const runBtn = p.getByRole('button', { name: /執行流程|執行中/ });
  await s.step('按「執行流程」', p.getByRole('button', { name: /執行流程/, exact: false }).first(), 'click');
  const result = p.getByRole('region', { name: '上次執行結果' });
  // 等「這一次」執行跑完：按鈕先變「執行中…」(disabled) 再回到「執行流程」(enabled)，避免讀到上一位的舊結果
  await s.wait(capResult, async () => {
    await expect(runBtn).toBeDisabled({ timeout: 60_000 }).catch(() => undefined);
    await expect(runBtn).toBeEnabled({ timeout: 20 * 60_000 });
    try {
      await expect(result).toContainText(/執行成功|執行失敗/, { timeout: 30_000 });
    } catch {
      // 長時間同步執行時，UI 可能先回「連線中斷…伺服器可能仍在處理，請重新整理頁面確認結果」。
      // 依畫面指示重新整理、重新選到工作流，到結果區讀伺服器已完成的結果（見 ISSUES G4-12）。
      log(`${pidStr}：UI 顯示連線中斷／未即時顯示結果，依指示重新整理後確認伺服器結果`);
      await p.reload();
      await p.waitForLoadState('networkidle').catch(() => undefined);
      await llmTabLink(p, 'LangGraph 工作流').click().catch(() => undefined);
      await p.getByRole('list', { name: '工作流列表' }).getByRole('button', { name: new RegExp(FLOW) }).click().catch(() => undefined);
      await expect(result).toContainText(/執行成功|執行失敗/, { timeout: 10 * 60_000 });
    }
  });
  const text = flat(await result.innerText());
  log(`${pidStr} 執行結果（節錄）：${text.slice(0, 500)}`);
  if (!text.includes('執行成功')) { log(`警告：${pidStr} 工作流未成功`); return; }
  await s.step('按「執行結果」看逐節點輸出', tabs.getByRole('tab', { name: '執行結果' }), 'click');
  const nodes = p.getByRole('list', { name: '逐節點結果' });
  const nodesText = flat(await nodes.innerText());
  log(`${pidStr} 逐節點（節錄）：${nodesText.slice(0, 700)}`);
  await s.step(capEvidence, nodes, undefined, { zoom: false, detail: '每個節點列出狀態與輸出；抽取節點的每個值都附 evidence（病歷原文）。' });
  const whole = text + ' ' + nodesText;
  if (!whole.includes(expect_.expectStatus)) log(`警告：${pidStr} 預期狀態「${expect_.expectStatus}」未在結果中出現`);
  for (const t of expect_.expectText) if (!whole.includes(t)) log(`警告：${pidStr} 結果中找不到預期字串「${t}」`);
}

/** ca01 申請專案綁定、同角色範圍（含 coding，可執行工作流）的 API 權杖，回傳明文（只在記憶體） */
async function issueToken(s: Awaited<ReturnType<typeof startScenario>>, p: import('@playwright/test').Page, log: (t: string) => void): Promise<string> {
  await s.step('ca01 開帳號選單', p.getByRole('button', { name: /ca01/ }).first(), 'click');
  await s.step('按「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  const tf = p.getByRole('form', { name: '申請新權杖' });
  await expect(tf).toBeVisible({ timeout: 30_000 });
  await deleteTokens(p, log); // 清掉上一輪（鏡頭外）
  await s.step('「專案」選本專案', tf.getByLabel('專案'), { select: { label: PROJECT } });
  await s.step('「名稱」輸入權杖名稱', tf.getByLabel('名稱（必填）'), { fill: TOKEN_NAME });
  const scope = tf.getByRole('group', { name: '權限範圍' });
  log(`權限範圍選項：${flat(await scope.innerText()).slice(0, 300)}`);
  const roleScope = scope.getByRole('radio', { name: /同我在專案的角色/ });
  if (await roleScope.count()) await s.step('權限範圍選「同我在專案的角色」', roleScope, 'click', { detail: '綁定本專案、同角色權限（含 Coding，可執行工作流）。' });
  await s.step('按「產生權杖」', tf.getByRole('button', { name: '產生權杖' }), 'click');
  // 真正的權杖區塊：標題列為「你的權杖」（例子區塊的內文含 <你的權杖> 佔位字，需排除）
  const tokenBlock = p.getByRole('figure').filter({ has: p.getByText('你的權杖', { exact: true }) });
  await expect(tokenBlock).toBeVisible();
  const raw = (await tokenBlock.locator('.ui-code__text').innerText()).trim();
  log(`已產生 API 權杖（長度 ${raw.length}，不顯示內容）`);
  await p.getByRole('button', { name: '我已複製，關閉' }).click().catch(() => undefined); // 不截圖含完整權杖的畫面
  return raw;
}

async function deleteTokens(p: import('@playwright/test').Page, log: (t: string) => void) {
  const table = p.getByRole('table', { name: '我的權杖' });
  await expect(table.or(p.getByText(/還沒有|沒有任何權杖/).first())).toBeVisible({ timeout: 30_000 }).catch(() => undefined);
  for (let i = 0; i < 6; i++) {
    const del = table.getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}`, exact: true });
    if (!(await del.count())) break;
    await del.first().click();
    await p.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click().catch(() => undefined);
    await p.waitForTimeout(800);
  }
  log('已刪除本示範的 API 權杖');
}

function splitCsv(line: string): string[] {
  const out: string[] = []; let cur = ''; let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur); return out;
}

/** 把輸出 CSV 的「狀態」與 answers.csv 的 expected_status 逐位比對，回傳不符清單 */
function diffExpected(outCsv: string, log: (t: string) => void): string[] {
  const ansPath = path.join(LLM_DATA, 'answers.csv');
  if (!fs.existsSync(ansPath)) { log('找不到 answers.csv，略過比對'); return []; }
  const parse = (file: string) => {
    const lines = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
    const head = splitCsv(lines[0]);
    return lines.slice(1).map((l) => { const c = splitCsv(l); return Object.fromEntries(head.map((h, i) => [h, c[i]])); });
  };
  const expected = new Map(parse(ansPath).map((r) => [r['patient_id'], r['expected_status']]));
  const mism: string[] = [];
  for (const r of parse(outCsv)) {
    const id = r['病歷號']; const got = r['狀態']; const exp = expected.get(id);
    if (exp && got && exp !== got) mism.push(`${id} 期望 ${exp} 得到 ${got}`);
  }
  return mism;
}
