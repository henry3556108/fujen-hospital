import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_DICOM, C_PROJECT, DEPLOY_TITLE, MANUAL, cPage, evidPath, flat, modelTabs } from './acc-common-C';
import { CLS_MODEL, fillStep } from './acc-common-B2';
import { uploadStep } from './acc-common-BR3';
import { dropToken, openModelR4, rowToTop, webToken } from './acc-common-BR4';
import { startScenario, type Scenario } from './kit';
import { before, sample } from './acc-common-BR6';
import { userPage } from '../e2e-acceptance/ops';

// 七-8：pi01 部署影像分類模型並勾選「開放給所有帳號」→「修改授權帳號」表單看得到已勾選 →「給資訊人員：程式呼叫方式」
// RESTful（curl）與 gRPC（grpcurl）呼叫範例並列、「下載 inference.proto」→ 線上推論測試；md01 在模型清單看到；
// user01（沒有加入任何專案）在網頁右上角帳號 →「API 存取權杖」申請「服務呼叫」權杖（畫面上遮蔽）：curl（REST）呼叫 10 次都 200、
// grpcurl（gRPC）成功、不帶權杖回 Unauthenticated；pi01 取消「開放給所有帳號」（只授權 md01）後 user01 的 REST 10 次都 403、gRPC 回
// PermissionDenied；最後改回開放給所有帳號。鏡頭外刪除這張權杖。
// 「推論服務歷史紀錄」看到「程式呼叫（gRPC）」。Token 只在記憶體，經環境變數／stdin 傳給 curl、grpcurl，輸出一律 ***。
const FILE = path.join(C_DICOM, 'study_0019/series_001/IM0002.dcm');
const GATEWAY = (process.env.GATEWAY || 'https://192.168.1.97').replace(/\/$/, '');
const GRPC_ADDR = '192.168.1.97:50051';
const GRPC_METHOD = 'aiplatform.inference.v1.Inference/Predict';
const TOKEN_NAME = 'ZZ素材_推論呼叫';
const now = () => new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
const head = () => `主機 ${os.hostname()}（192.168.1.97）　時間 ${now()}`;

/** curl（REST）：Token 經 stdin 設定檔傳入，不出現在指令列 */
function curlRest(token: string, url: string) {
  try {
    return execFileSync('curl', ['-sk', '-w', '\nHTTP %{http_code}\n', '-K', '-', '-X', 'POST', url, '-F', `files=@${FILE}`], {
      input: `header = "Authorization: Bearer ${token}"\n`, encoding: 'utf8',
    });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? e);
  }
}

/**
 * grpcurl（docker fullstorydev/grpcurl:v1.9.3）：在含 inference.proto 與影像檔的目錄，用手冊上的同一行指令執行
 * （影像以 $(base64 -w0 IM0002.dcm) 帶入 files[].data）。Token 經環境變數 TOKEN 與 -expand-headers 帶入。
 */
function grpcurl(token: string | null, protoDir: string, deployment: string) {
  const img = path.basename(FILE);
  const lines = [
    `docker run --rm -i --network host -v $PWD:/proto:ro${token ? ' -e TOKEN' : ''} fullstorydev/grpcurl:v1.9.3 \\`,
    `    -insecure -import-path /proto -proto inference.proto \\`,
    ...(token ? [`    -expand-headers -H 'authorization: Bearer \${TOKEN}' \\`] : []),
    `    -d @ ${GRPC_ADDR} ${GRPC_METHOD} \\`,
    `    <<< "{\\"deployment\\": \\"${deployment}\\", \\"files\\": [{\\"name\\": \\"${img}\\", \\"data\\": \\"$(base64 -w0 ${img})\\"}]}"`,
  ];
  const cmd = lines.join('\n');
  let out = '';
  let code = 0;
  try {
    out = execFileSync('bash', ['-c', cmd], { cwd: protoDir, encoding: 'utf8', env: { ...process.env, TOKEN: token ?? '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; status?: number };
    out = `${x.stdout ?? ''}${x.stderr ?? ''}`;
    code = x.status ?? 1;
  }
  const shown = lines.map((l, i) => (i === 0 ? `$ ${l}` : l)).join('\n');
  const masked = token ? out.split(token).join('***') : out;
  return { shown, out: `${masked.trimEnd()}\n（結束碼 ${code}）`, code };
}

/** curl 呼叫 n 次，只記 HTTP 狀態碼（權杖經 stdin 設定檔傳入） */
function curlCodes(token: string, url: string, n: number) {
  const codes: string[] = [];
  for (let i = 0; i < n; i++) {
    try {
      codes.push(execFileSync('curl', ['-sk', '-o', '/dev/null', '-w', '%{http_code}', '-K', '-', '-X', 'POST', url, '-F', `files=@${FILE}`], {
        input: `header = "Authorization: Bearer ${token}"\n`, encoding: 'utf8',
      }).trim());
    } catch (e) {
      codes.push(String((e as { stdout?: string }).stdout ?? 'ERR').trim());
    }
  }
  const count = new Map<string, number>();
  for (const c of codes) count.set(c, (count.get(c) ?? 0) + 1);
  return { codes, summary: [...count].map(([c, k]) => `${String(k).padStart(7)} ${c}`).join('\n') };
}

async function shell(s: Scenario, caption: string, lines: string) {
  await s.terminal(caption, 'MAIES — bash', lines.split('\n').slice(0, 24).map((l) => (l.startsWith('$ ') ? { cmd: l.slice(2) } : { out: l, mark: /HTTP 200|HTTP 403|^\s+10 \d{3}$|Unauthenticated|PermissionDenied|inferenceId|"label"/.test(l) })), { hold: 2500 });
}

test('P07-08 部署、所有帳號可用、RESTful 與 gRPC、線上推論', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  // 鏡頭外：重跑時先停止上次的同名部署
  {
    const { ctx, page } = await cPage(browser, 'pi01');
    await page.goto('/models');
    const links = page.getByRole('table', { name: '模型清單' }).locator('tbody tr a[href^="/models/"]');
    await expect(links.first()).toBeVisible();
    const ids = [...new Set((await links.evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))).map((h) => /\/models\/(\d+)/.exec(h)?.[1]).filter(Boolean))];
    for (const id of ids) {
      await page.goto(`/models/${id}/share`);
      await page.waitForLoadState('networkidle').catch(() => undefined);
      const stop = page.getByRole('button', { name: `停止部署「${DEPLOY_TITLE}」`, exact: true });
      if (await stop.count()) {
        await stop.first().click();
        await page.getByRole('dialog').getByRole('button', { name: '停止部署' }).click();
        await expect(page.getByText(`已停止部署「${DEPLOY_TITLE}」`)).toBeVisible();
      }
    }
    await ctx.close();
  }

  const s = await startScenario(browser, { id: 'P07-08', title: '部署模型、開放所有帳號、RESTful 與 gRPC 呼叫', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'pi01', project: C_PROJECT, prep: [
    '交付環境中這個模型已部署為「ZZ素材_胸部影像分類」（技術名稱 model-89）。自己練習時請改選一個尚未部署的模型，顯示名稱、權杖名稱改用自己的前綴（例如 練習_胸部影像分類、練習_推論呼叫）。技術名稱以「給資訊人員：程式呼叫方式」顯示的為準，下方指令中的 model-89 要換成它。練習完在「已部署的模型」按「停止部署」，並刪除權杖。',
    '本節中途會改用 md01、user01 登入（user01 是沒有加入任何專案的系統帳號），最後改回 pi01。',
    '資訊人員的指令（下方「資訊人員以 RESTful 與 gRPC 呼叫」）在主機或任何能連到平台的電腦執行，需要 curl 與 Docker（gRPC 用 fullstorydev/grpcurl:v1.9.3 映像，第一次執行會自動下載）；把範例影像與下方按「下載 inference.proto」下載的檔案放在同一個資料夾，在這個資料夾執行指令。',
  ], files: [sample('七-8', 'IM0002.dcm')] });
  await openModelR4(s, CLS_MODEL, {
    detail: `這就是七-1～七-7 用的「${DEPLOY_TITLE}」（訓練 #90 的影像分類模型）。七-1～七-7 的畫面是在這個模型部署之後拍的，清單顯示部署時設定的顯示名稱；本節從部署前開始示範，所以清單暫時只顯示模型名稱 ${CLS_MODEL}，下面設定顯示名稱並部署後，清單改顯示「${DEPLOY_TITLE}」。`,
  });
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  const form = p.getByRole('form', { name: '部署並設定權限' });
  await expect(form).toBeVisible();
  await fillStep(s, `「顯示名稱」輸入 ${DEPLOY_TITLE}`, form.getByLabel('顯示名稱（同事看到的名稱，可用中文）'), DEPLOY_TITLE);
  await expect(form.getByLabel('授權帳號（以逗號分隔）')).toHaveValue('');
  const all = form.getByRole('checkbox', { name: '開放給所有帳號' });
  await s.step('勾選「開放給所有帳號」', all, 'click', {
    detail: '勾選後平台上所有帳號（包含之後才新增的帳號，不必是本專案成員）都可以用自己的 Token 程式呼叫這個部署，「授權帳號」可以空白。',
  });
  await expect(all).toBeChecked();
  await p.keyboard.press('Escape');
  await s.step('授權帳號空白、已勾選「開放給所有帳號」', form, undefined, { zoom: false });
  await s.step('按「部署並設定權限」', form.getByRole('button', { name: '部署並設定權限' }), 'click');
  const ok = p.getByRole('status').filter({ hasText: `已把「${DEPLOY_TITLE}」開放給所有帳號（含之後新增的帳號）` }).first();
  await expect(ok).toBeVisible();
  console.log(`[P07-08] ${flat(await ok.innerText())}`);
  await s.step('右上角顯示已開放給所有帳號', ok, undefined, { detail: '提示約 10 秒後自動消失。' });
  const list = p.getByRole('table', { name: '已部署的模型' });
  const deployed = list.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: DEPLOY_TITLE, exact: true }) }).first();
  await expect(deployed).toContainText('所有帳號（含之後新增的帳號）');
  await s.step('「授權給」顯示「所有帳號（含之後新增的帳號）」', deployed, undefined, { zoom: false });

  // 修改授權帳號表單：已勾選
  const edit = p.getByRole('form', { name: '修改授權帳號' });
  await s.step(`按「修改授權帳號「${DEPLOY_TITLE}」」`, deployed.getByRole('button', { name: `修改授權帳號「${DEPLOY_TITLE}」`, exact: true }), 'click');
  await expect(edit.getByRole('checkbox', { name: '開放給所有帳號' })).toBeChecked();
  await p.waitForTimeout(400);
  await s.step('右側滑出面板，「開放給所有帳號」為已勾選', edit, undefined, {
    zoom: false,
    detail: '已部署的模型目前開放給誰，看「授權給」欄或這個表單；取消勾選後改回只有授權帳號可以呼叫。',
  });
  await s.step('按面板裡的「取消」關閉', edit.getByRole('button', { name: '取消', exact: true }), 'click');
  await expect(edit).toBeHidden();

  // 給資訊人員：RESTful 與 gRPC
  await s.step('展開「給資訊人員：程式呼叫方式」', p.locator('summary', { hasText: '給資訊人員：程式呼叫方式' }), 'click');
  const ep = p.getByRole('table', { name: '程式呼叫端點' });
  const epText = flat(await ep.innerText());
  console.log(`[P07-08] 端點：${epText}`);
  const dRow = ep.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: DEPLOY_TITLE, exact: true }) }).first();
  const techName = flat(await dRow.locator('td').first().innerText());
  const endpoint = /\/api\/inference\/[^\s/]+\/predict/.exec(flat(await dRow.innerText()))?.[0];
  if (!endpoint) throw new Error(`找不到端點：${epText}`);
  await s.step('列出技術名稱與 RESTful 呼叫端點', ep, undefined, {
    detail: `「${DEPLOY_TITLE}」的技術名稱 ${techName}，RESTful 端點 POST ${endpoint}；gRPC 用主機的 50051 埠，方法 ${GRPC_METHOD}，deployment 欄位填技術名稱。`,
  });
  const grpcEx = p.getByLabel(`「${techName}」的 gRPC 呼叫範例`, { exact: true });
  await expect(grpcEx).toBeVisible();
  const both = p.locator('.trn-chart-grid').filter({ has: grpcEx }).first();
  console.log(`[P07-08] gRPC 範例：${flat(await grpcEx.innerText())}`);
  await s.step('「RESTful」與「gRPC」呼叫範例並列', both, undefined, { zoom: false });
  const dl = p.waitForEvent('download');
  await s.step('按「下載 inference.proto」', p.getByRole('button', { name: '下載 inference.proto', exact: true }), 'click', {
    detail: 'inference.proto 是 gRPC 介面定義，grpcurl 或其他語言的 gRPC 程式用它呼叫。',
  });
  const d = await dl;
  const protoFile = evidPath('07', 'p07-08_F1-inference.proto');
  await d.saveAs(protoFile);
  const protoDir = fs.mkdtempSync(path.join(os.homedir(), 'fujen-prod/manual/tmp/p0708-'));
  fs.copyFileSync(protoFile, path.join(protoDir, 'inference.proto'));
  fs.chmodSync(protoDir, 0o755);
  fs.chmodSync(path.join(protoDir, 'inference.proto'), 0o644);
  fs.copyFileSync(FILE, path.join(protoDir, path.basename(FILE)));
  fs.chmodSync(path.join(protoDir, path.basename(FILE)), 0o644);
  console.log(`[P07-08] proto：${d.suggestedFilename()}`);

  // 線上推論測試
  const call = p.getByRole('form', { name: '線上推論測試' });
  await uploadStep(s, '「線上推論測試」按「選擇檔案」選一張影像', call.getByRole('button', { name: '選擇檔案' }), FILE, { detail: '選範例檔 `範例檔/七-8/IM0002.dcm`。' });
  await s.step('按「送出線上推論測試」', call.getByRole('button', { name: /^送出線上推論測試/ }), 'click');
  const reply = call.getByText(/^呼叫成功（推論紀錄 #\d+）。/);
  await s.wait('等待呼叫結果', () => expect(reply).toBeVisible({ timeout: 120_000 }), { manual: false });
  await s.step('顯示「呼叫成功（推論紀錄 #…）」', reply, undefined, { detail: '影像模型的回應內容預設收合，要看時展開下方「回應內容（JSON）」。' });
  const replySum = call.locator('summary', { hasText: '回應內容（JSON）' });
  await s.step('展開「回應內容（JSON）」', replySum, 'click');
  const replyPre = call.getByLabel('線上推論測試的回應');
  await expect(replyPre).toBeVisible();
  console.log(`[P07-08] ${flat(await reply.innerText())}；${flat(await replyPre.innerText()).slice(0, 300)}`);
  await s.step('顯示回應內容', call, undefined, { zoom: false, detail: '回應的每筆結果除了 `label`、`scores`（各類別機率）外，還有 `index`（第幾個上傳的檔案，從 0 起算）與 `dicom`（從 DICOM 檔頭讀出的 Accession、病歷號、檢查日期、Modality 等），呼叫端可用來對回自己的影像；不是 DICOM 的檔案沒有 `dicom`。' });

  // 呼叫說明：取得 Token 改為網頁「API 存取權杖」
  await s.step('點「呼叫說明」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '呼叫說明' }), 'click');
  const guide = p.locator('.ui-card').filter({ has: p.getByText('呼叫說明', { exact: true }) }).first();
  await expect(guide).toContainText('API 存取權杖');
  console.log(`[P07-08] 呼叫說明：${flat(await guide.innerText()).slice(0, 400)}`);
  await s.step('「呼叫說明」寫明以「API 存取權杖」申請權杖', guide, undefined, {
    zoom: false,
    detail: '授權帳號（部署設為「開放給所有帳號」時任何帳號）登入平台，從右上角帳號選單的「API 存取權杖」申請權杖，沒有加入專案的帳號選「服務呼叫」；其他帳號呼叫會收到 403 並留下稽核紀錄。',
  });
  const tokenHow = p.getByRole('figure').filter({ hasText: /^\s*取得 Token/ }).first();
  await expect(tokenHow).toBeVisible();
  console.log(`[P07-08] 取得 Token：${flat(await tokenHow.innerText())}`);
  await s.step('「取得 Token」列出申請步驟與呼叫範例', p.locator('.trn-chart-grid').filter({ has: tokenHow }).first(), undefined, { zoom: false });

  // md01 看到
  await s.switchUser('md01', C_PROJECT);
  await s.step('改用 md01 登入，按「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click', { detail: `右上角「登出」後以 md01 登入，畫面上方的「目前專案」選 ${C_PROJECT}，再按左側選單的「模型部署與推論服務」。` });
  const models = p.getByRole('table', { name: '模型清單' });
  const mrow = models.locator('tbody tr').filter({ hasText: DEPLOY_TITLE }).first();
  await expect(mrow).toBeVisible({ timeout: 30_000 });
  const undoTop = await rowToTop(mrow);
  console.log(`[P07-08] md01 看到：${flat(await mrow.innerText())}`);
  await s.step('md01 的模型清單出現這個模型', mrow, undefined);
  await undoTop();

  // user01：網頁「API 存取權杖」申請服務呼叫權杖
  await s.switchUser('user01');
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const tk = await webToken(s, 'user01', TOKEN_NAME, {
    who: '改用 user01 登入，',
    detailScope: 'user01 是系統帳號，沒有加入任何專案（也不是專案「ZZ素材_建模」的成員），所以只有「服務呼叫」一個選項：只能呼叫已授權給自己的模型推論與 LLM 內部服務。',
  });
  const token = tk.raw;
  const url = `${GATEWAY}${endpoint}`;
  const shownUrl = `https://192.168.1.97${endpoint}`;
  const rest = curlRest(token, url).split(token).join('***');
  const restBlock = `$ export TOKEN=***   # 貼上剛才複製的權杖\n$ curl -sk -w '\\nHTTP %{http_code}\\n' -H "Authorization: Bearer $TOKEN" -X POST ${shownUrl} -F "files=@${path.basename(FILE)}"\n${rest.trimEnd()}`;
  const loopCmd = `$ for i in $(seq 10); do curl -sk -o /dev/null -w '%{http_code}\\n' -H "Authorization: Bearer $TOKEN" -X POST ${shownUrl} -F "files=@${path.basename(FILE)}"; done | sort | uniq -c`;
  const ok10 = curlCodes(token, url, 10);
  const okBlock = `${loopCmd}\n${ok10.summary}`;
  const g0 = grpcurl(null, protoDir, techName);
  const g1 = grpcurl(token, protoDir, techName);
  console.log(`[P07-08] REST：${rest.slice(0, 300)}\n[P07-08] REST 10 次：${ok10.codes.join(',')}\n[P07-08] gRPC 無 Token：${g0.out}\n[P07-08] gRPC user01：${g1.out.slice(0, 600)}`);
  expect(rest).toContain('HTTP 200');
  expect(ok10.codes.every((c) => c === '200')).toBe(true);
  expect(g0.out).toMatch(/Unauthenticated/);
  expect(g1.code).toBe(0);
  await shell(s, 'user01 以權杖用 curl 呼叫 RESTful 端點', restBlock);
  await shell(s, '再連續呼叫 10 次，10 次都 HTTP 200', okBlock);
  await shell(s, '不帶權杖的 gRPC 呼叫被拒絕', `${g0.shown}\n${g0.out}`);
  await shell(s, 'user01 以 grpcurl 呼叫 gRPC 成功', `${g1.shown}\n${g1.out}`);

  // pi01 取消開放給所有帳號 → user01 PermissionDenied → 改回
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.switchUser('pi01', C_PROJECT);
  await openModelR4(s, CLS_MODEL, { who: `改用 pi01 登入（「目前專案」選 ${C_PROJECT}），` });
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  await s.step(`按「修改授權帳號「${DEPLOY_TITLE}」」`, deployed.getByRole('button', { name: `修改授權帳號「${DEPLOY_TITLE}」`, exact: true }), 'click');
  const editAll = edit.getByRole('checkbox', { name: '開放給所有帳號' });
  await s.step('取消勾選「開放給所有帳號」', editAll, 'click');
  const users = edit.getByLabel(`「${DEPLOY_TITLE}」授權帳號（以逗號分隔）`);
  await users.fill('md01');
  await s.step('「授權帳號」只填 md01', users, undefined);
  await s.step('按「儲存授權帳號」', edit.getByRole('button', { name: '儲存授權帳號', exact: true }), 'click', { detail: '儲存後面板關閉，右上角顯示「已更新…的授權帳號：md01。」' });
  await expect(edit).toBeHidden();
  await expect(deployed).toContainText('md01');
  await expect(deployed).not.toContainText('所有帳號（含之後新增的帳號）');
  await s.step('「授權給」改成 md01', deployed, undefined, { zoom: false });
  const rest403 = curlRest(token, url).split(token).join('***');
  const no10 = curlCodes(token, url, 10);
  const g2 = grpcurl(token, protoDir, techName);
  console.log(`[P07-08] 取消開放後 REST：${rest403}\n[P07-08] REST 10 次：${no10.codes.join(',')}\n[P07-08] gRPC 取消開放後 user01：${g2.out}`);
  expect(rest403).toContain('HTTP 403');
  expect(no10.codes.every((c) => c === '403')).toBe(true);
  expect(g2.out).toMatch(/PermissionDenied/);
  const denyBlock = `$ curl -sk -w '\\nHTTP %{http_code}\\n' -H "Authorization: Bearer $TOKEN" -X POST ${shownUrl} -F "files=@${path.basename(FILE)}"\n${rest403.trimEnd()}\n${loopCmd}\n${no10.summary}`;
  await shell(s, 'user01 再呼叫 RESTful：10 次都 403', denyBlock);
  await shell(s, 'user01 再呼叫 gRPC：PermissionDenied', `${g2.shown}\n${g2.out}`);
  await s.step(`再按「修改授權帳號「${DEPLOY_TITLE}」」`, deployed.getByRole('button', { name: `修改授權帳號「${DEPLOY_TITLE}」`, exact: true }), 'click');
  await s.step('勾回「開放給所有帳號」', editAll, 'click');
  await s.step('按「儲存授權帳號」', edit.getByRole('button', { name: '儲存授權帳號', exact: true }), 'click');
  await expect(edit).toBeHidden();
  await expect(deployed).toContainText('所有帳號（含之後新增的帳號）');
  await s.step('「授權給」回到所有帳號', deployed, undefined, { zoom: false });

  // 推論服務歷史紀錄：程式呼叫（gRPC）
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const hist = p.getByRole('table', { name: '推論服務歷史紀錄' });
  const grow = hist.locator('tbody tr').filter({ hasText: '程式呼叫（gRPC）' }).first();
  await expect(grow).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-08] 歷史：${flat(await hist.innerText()).slice(0, 500)}`);
  await s.step('gRPC 呼叫的方式為「程式呼叫（gRPC）」', grow, undefined, { detail: '使用者 user01；同一個模型的 RESTful 呼叫方式為「程式呼叫」。' });
  await s.finish();

  // 證據檔
  fs.writeFileSync(evidPath('07', 'p07-08_C1.txt'), [
    head(),
    '# 呼叫者 user01（系統帳號，沒有加入任何專案，不是專案「ZZ素材_建模」的成員；部署設為「開放給所有帳號」，沒有逐一填授權帳號）。',
    `# 權杖由 user01 在平台網頁右上角帳號 →「API 存取權杖」→「申請新權杖」（名稱 ${TOKEN_NAME}、有效期限 1 天、權限範圍「服務呼叫」）產生，列表代號 ${tk.code}；原文以 *** 表示。`,
    '', '# 1. 部署設為「開放給所有帳號」：呼叫 1 次（完整回應）＋連續 10 次', restBlock, okBlock,
    '', '# 2. pi01 取消「開放給所有帳號」、授權帳號只留 md01 後，user01 以同一張權杖呼叫 1 次＋連續 10 次', denyBlock,
    '', '# 之後 pi01 再勾回「開放給所有帳號」（已還原）；示範用權杖已刪除。', '',
  ].join('\n'));
  fs.writeFileSync(evidPath('07', 'p07-08_C2.txt'), [
    head(),
    `# gRPC 推論：${GRPC_ADDR}（TLS，院內 CA，測試用 -insecure），方法 ${GRPC_METHOD}；inference.proto 由「模型部署」分頁「下載 inference.proto」取得。`,
    `# 部署「${DEPLOY_TITLE}」的技術名稱 ${techName}。權杖同 C1（user01 在網頁「API 存取權杖」申請），經容器環境變數 TOKEN 帶入，以 *** 表示。`,
    '', '# 1. 不帶 Token', g0.shown, g0.out,
    '', '# 2. user01 帶 Token（部署設為「開放給所有帳號」）', g1.shown, g1.out,
    '', '# 3. pi01 取消「開放給所有帳號」、授權帳號只留 md01 後，user01 再呼叫', g2.shown, g2.out,
    '', '# 之後 pi01 再勾回「開放給所有帳號」（已還原）。', '',
  ].join('\n'));
  fs.rmSync(protoDir, { recursive: true, force: true });
  // 鏡頭外：刪除示範權杖
  {
    const { ctx, page } = await userPage(browser, 'user01');
    await page.goto('/');
    await dropToken(page, tk.id);
    await ctx.close();
  }
});
