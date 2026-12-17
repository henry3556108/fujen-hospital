import { ensurePortForward } from './acc-env-G5'; // 先帶入 Grafana／Mailpit 密碼（acc-common-A、D 載入時就讀）
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { GRAFANA, PROM, ALERTMGR, bypassLocal, grafanaLogin, GRAFANA_PW } from './acc-common-A';
import { FHIR_PROJECT, ensureFhirZZ, hookMessages, mailpitSearch, monitorAuth } from './acc-common-D';
import { DASH_NOTE, MANUAL } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';
import { chosen, filled } from './acc-common-C2';

// 招標十-4：異常事件告警。admin01 在「GPU／CPU 伺服器管理 › 測試工作」送一件故意失敗的資料清洗（CPU）工作到 ZZ素材_FHIR，
// 觸發 Prometheus 規則 PlatformJobFailed（category=job-failure）→ Alertmanager 依發送規則寄到 Mailpit、送到 Webhook 記錄器。
// 再看 Grafana「Alert rules」、Prometheus「Alerts」「Rules」（分類標籤）、Alertmanager「Status」（route、receivers、inhibit_rules、
// repeat_interval）與「系統監控」的監控工具。Prometheus、Alertmanager 以 kubectl port-forward 在本機開啟（唯讀）。
test('P10-04 告警機制與通知', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  await ensureFhirZZ(browser);
  const stopProm = await ensurePortForward('prometheus', 19090, 9090);
  const stopAm = await ensurePortForward('alertmanager', 19093, 9093);
  try {
  const s = await startScenario(bypassLocal(browser), { id: 'P10-04', title: '告警分類、發送規則、重複告警處理與發送管道', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['需要專案 ZZ素材_FHIR（十一-1「開始前」① 建立；任何自己可用的專案都可以）。', 'Mailpit 與告警 Webhook 記錄器用帳號 ops 登入。帳密由資訊人員在平台主機查詢：帳號 `kubectl -n monitoring get secret monitoring-ui-password -o jsonpath=\'{.data.username}\' | base64 -d`，密碼把指令中的 username 換成 password。', '後半的 Prometheus、Alertmanager 畫面由資訊人員在平台主機先執行 `kubectl -n monitoring port-forward svc/prometheus 19090:9090` 與 `kubectl -n monitoring port-forward svc/alertmanager 19093:9093`（各開一個終端機，用完按 Ctrl+C）。若顯示「address already in use」，表示主機上已有轉送在執行，直接開 http://127.0.0.1:19093（或 19090）即可；或改用其他埠，例如 `kubectl -n monitoring port-forward svc/alertmanager 19094:9093` 並開 http://127.0.0.1:19094。'] });
  await monitorAuth(p);
  s.section('說明', '本節前半（平台「系統監控」、Mailpit、告警 Webhook 記錄器、稽核紀錄）由系統管理者在網頁操作；後半的 Prometheus、Alertmanager 畫面由資訊人員在平台主機上操作。Prometheus、Alertmanager 只在叢集內；以 `kubectl port-forward` 在主機本機開啟（Prometheus http://127.0.0.1:19090、Alertmanager http://127.0.0.1:19093）。Mailpit（https://192.168.1.97:8025）與告警 Webhook 記錄器（https://192.168.1.97:8026）使用帳號 ops 登入。告警信與 Webhook 記錄器的時間都是台灣時間。');

  // 告警分類與發送管道（平台讀 Alertmanager 設定）
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click', { detail: DASH_NOTE });
  const routing = p.getByRole('table', { name: '告警分類與發送管道' });
  await expect(routing.locator('tbody tr')).toHaveCount(4, { timeout: 20_000 });
  const rows = await routing.locator('tbody tr').evaluateAll((trs) =>
    trs.map((tr) => {
      const th = tr.querySelector('th');
      const label = (th?.childNodes[0]?.textContent ?? '').trim();
      const cat = th?.querySelector('span')?.textContent?.trim();
      const ch = [...tr.querySelectorAll('td:nth-of-type(1) .ui-badge')].map((b) => b.textContent?.trim()).filter(Boolean);
      return `${label}${cat ? `（${cat}）` : ''} → ${ch.join('＋')}`;
    }),
  );
  console.log(`[P10-04] 告警分類與發送管道：${rows.join(' ／ ')}`);
  const card = p.locator('.ui-card, section, div').filter({ has: routing }).filter({ hasText: '每一類告警的管道由' }).last();
  await s.step('「告警分類與發送管道」卡：四類告警各自的管道', card.or(routing).first(), undefined, {
    zoom: false,
    detail: `四列：${rows.join('；')}。分類來自告警規則的 category 標籤；每列另列分組依據，重複告警 4h 內不重送。`,
  });

  // 觸發一筆告警：故意失敗的測試工作
  await s.step('按左側選單的「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  await s.step('按上方分頁「測試工作」', p.locator('main').getByRole('link', { name: '測試工作', exact: true }), 'click');
  const picker = p.locator('#jobs-project');
  await chosen(s, `「送出到專案」選 ${FHIR_PROJECT}`, picker, { label: FHIR_PROJECT });
  const form = p.getByRole('form', { name: '送出工作' });
  await chosen(s, '「工作種類」選「資料清洗（CPU）」', form.getByLabel('工作種類'), { label: '資料清洗（CPU）' }, '不使用 GPU。');
  await filled(s, '「執行秒數」填 5', form.getByLabel('執行秒數（1–3600）'), '5');
  await form.getByRole('checkbox').check();
  await expect(form.getByRole('checkbox')).toBeChecked();
  await s.step('勾選「讓這件工作以失敗結束」（勾選框已打勾）', form.getByRole('checkbox'), undefined, { detail: '示範用：讓工作失敗，觸發告警規則 PlatformJobFailed（分類 job-failure）。失敗工作會計入管理後台 Dashboard 的「失敗工作」。' });
  const submitAt = Date.now();
  await s.step('按「送出工作」', form.getByRole('button', { name: '送出工作' }), 'click');
  const jobs = p.getByRole('table', { name: '工作列表' });
  const row = jobs.locator('tbody tr').first();
  await s.wait('工作結束，狀態「失敗」', () => expect(row).toContainText('失敗', { timeout: 180_000 }), { manual: false });
  await s.step('工作列表最新一筆狀態「失敗」', row);

  // Alertmanager 寄信（Mailpit）
  let subject = '';
  await s.wait('等 Alertmanager 發出告警通知', async () => {
    for (let i = 0; i < 40 && !subject; i++) {
      const r = await mailpitSearch('subject:PlatformJobFailed');
      const m = r.messages.find((x) => Date.parse(x.Created) >= submitAt - 5000);
      if (m) subject = m.Subject;
      else await p.waitForTimeout(10_000);
    }
    expect(subject, '400 秒內沒有收到 PlatformJobFailed 告警信').not.toBe('');
  }, { manual: false });
  console.log(`[P10-04] 告警信主旨：${subject}`);
  const openTool = async (name: RegExp, caption: string) => {
    await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
    const tl = p.getByRole('list', { name: '監控工具' });
    await tl.scrollIntoViewIfNeeded();
    const link = tl.getByRole('link', { name }).first();
    await link.evaluate((a) => a.removeAttribute('target')); // 錄影維持同一個分頁（實際使用時開新分頁）
    await s.step(caption, link, 'click', { detail: '在新分頁開啟；瀏覽器跳出登入視窗時輸入帳號 ops 與密碼（取得方式見本節「開始前」）。' });
  };
  await openTool(/^Mailpit（開新分頁）/, '「監控工具」的 Mailpit 按「開啟」');
  const mail = p.getByText(subject, { exact: false }).first();
  await expect(mail).toBeVisible({ timeout: 30_000 });
  await s.step('Mailpit 收件匣收到「[FIRING:1] PlatformJobFailed」，點這封信', mail, 'click', {
    detail: `主旨：${subject}。Alertmanager 依發送規則（category=job-failure）送給 receiver ops-email-webhook：Email（ops@ai-platform.local）。`,
  });
  await p.waitForTimeout(2500);
  await s.note('信件列出告警名稱、分類（category）與工作名稱');

  // Alertmanager 送 Webhook
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openTool(/^告警 Webhook 記錄器（開新分頁）/, '「監控工具」的告警 Webhook 記錄器按「開啟」');
  const hook = p.getByRole('table', { name: '收到的通知' }).locator('tbody tr').filter({ hasText: 'PlatformJobFailed' }).first();
  await expect(hook).toBeVisible({ timeout: 60_000 });
  await s.step('Webhook 記錄器收到同一則（來源 Alertmanager）', hook, undefined, {
    detail: '平台工作失敗這一類的 receiver ops-email-webhook 同時以 Email 與 Webhook 發送。Webhook 記錄器是通訊軟體通知的示範接收端。',
  });

  // 三類告警各送一則測試告警＋重複告警抑制（附件冊 C-02-4）
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  const tform = p.getByRole('form', { name: '發送測試告警' });
  await tform.scrollIntoViewIfNeeded();
  const cat = tform.getByLabel('測試哪一類告警');
  const ids: Record<string, string> = {};
  const sentAt = Date.now();
  for (const [value, label, ch] of [
    ['job-failure', '平台工作失敗', 'Email 與 Webhook 都會收到'],
    ['resource', '資源異常', '只送 Webhook'],
    ['node', '節點失聯', '只送 Email'],
  ] as const) {
    await cat.selectOption(value);
    await expect(tform).toContainText('送到：');
    await s.step(`「測試哪一類告警」選「${label}」`, cat, undefined, { detail: `欄位下方「${(await tform.locator('.field__hint').innerText()).trim()}」（${ch}）。` });
    const resp = p.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/admin\/monitoring\/test-alert$/.test(r.url()));
    await s.step('按「發送測試告警」', tform.getByRole('button', { name: '發送測試告警', exact: true }), 'click');
    ids[value] = String(((await (await resp).json()) as { test_id: string }).test_id);
    const ok = tform.getByText(`已送出測試告警「${label}」`);
    await expect(ok).toBeVisible();
    await s.step(`出現「已送出測試告警「${label}」（測試編號 ${ids[value]}）」`, ok, undefined, { detail: (await ok.innerText()).trim() });
  }
  console.log(`[P10-04] 測試編號：${JSON.stringify(ids)}`);
  const respR = p.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/admin\/monitoring\/test-alert$/.test(r.url()));
  await s.step('「節點失聯」仍選著，按「同一則再送一次（示範重複抑制）」', tform.getByRole('button', { name: '同一則再送一次（示範重複抑制）' }), 'click');
  expect(((await (await respR).json()) as { test_id: string }).test_id).toBe(ids.node);
  const rep = tform.getByText(/已把同一則測試告警「節點失聯」/);
  await expect(rep).toBeVisible();
  await s.step('出現「已把同一則測試告警「節點失聯」…再送一次」：重複告警不重送', rep, undefined, { detail: (await rep.innerText()).trim() });
  // 等 1 分鐘以上，確認重送沒有產生第二封信
  const has = async () => {
    const r = await mailpitSearch('PlatformTestAlert');
    return r.messages.filter((m) => Date.parse(m.Created) >= sentAt - 5000);
  };
  await s.wait('等 1 分鐘以上，確認同一則不會再寄一次', async () => {
    await p.waitForTimeout(75_000);
    for (let i = 0; i < 20 && (await has()).length < 2; i++) await p.waitForTimeout(10_000);
  }, { manual: false });
  const mails = await has();
  const hooks = (await hookMessages()).filter((h) => /PlatformTestAlert/.test(JSON.stringify(h)) && Date.parse(h.received_at) >= sentAt - 5000);
  console.log(`[P10-04] 測試告警：Email ${mails.length} 封（${mails.map((m) => m.Subject).join(' ／ ')}）、Webhook ${hooks.length} 則`);
  const mailOf = (c: string) => mails.filter((m) => m.Subject.includes(`（${c}）`)).length; // 主旨：[FIRING:1] PlatformTestAlert（類別）
  expect(mailOf('job-failure'), '平台工作失敗應寄 1 封').toBe(1);
  expect(mailOf('resource'), '資源異常不寄 Email').toBe(0);
  expect(mailOf('node'), '節點失聯（含再送一次）只寄 1 封').toBe(1);
  const hookOf = (id: string) => hooks.filter((h) => JSON.stringify(h).includes(id)).length;
  expect(hookOf(ids['job-failure'])).toBe(1);
  expect(hookOf(ids.resource)).toBe(1);
  expect(hookOf(ids.node), '節點失聯不送 Webhook').toBe(0);

  await openTool(/^Mailpit（開新分頁）/, '「監控工具」的 Mailpit 按「開啟」');
  const search = p.getByPlaceholder(/Search/i).first();
  await search.fill('PlatformTestAlert');
  await s.step('上方搜尋框輸入 PlatformTestAlert（測試告警的告警名稱）', search);
  await search.press('Enter');
  await p.waitForTimeout(2500);
  for (const c of ['job-failure', 'node']) await expect(p.getByText(`PlatformTestAlert（${c}）`).first()).toBeVisible({ timeout: 20_000 });
  await expect(p.getByText('PlatformTestAlert（resource）')).toHaveCount(0);
  await s.note('搜尋結果最上面 2 封是這次的測試告警：平台工作失敗、節點失聯各 1 封（下面是之前發送的測試告警）', {
    detail: `主旨「[FIRING:1] PlatformTestAlert（job-failure）」與「[FIRING:1] PlatformTestAlert（node）」，時間是剛才發送的時間。這次的資源異常只送 Webhook，沒有寄信；節點失聯按了「同一則再送一次」，等 1 分鐘以上仍只有 1 封（重複告警抑制）。`,
  });
  await s.step('點「PlatformTestAlert（node）」那封信', p.getByText('PlatformTestAlert（node）').first(), 'click');
  await p.waitForTimeout(2500);
  await s.note('信件內容標「【測試告警】節點失聯（category=node）」，註明測試編號，不是真的故障', { detail: `測試編號 ${ids.node}；信中時間為台灣時間。` });

  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openTool(/^告警 Webhook 記錄器（開新分頁）/, '「監控工具」的告警 Webhook 記錄器按「開啟」');
  const hookTable = p.getByRole('table', { name: '收到的通知' });
  await expect(hookTable).toContainText(ids.resource, { timeout: 30_000 });
  await s.step('Webhook 記錄器最上面是這次的測試告警：平台工作失敗與資源異常各 1 則，沒有節點失聯', hookTable, undefined, {
    zoom: false,
    detail: `「收到時間（台灣時間）」欄為台灣時間。平台工作失敗（${ids['job-failure']}）送 Email＋Webhook；資源異常（${ids.resource}）只送 Webhook；節點失聯（${ids.node}）只送 Email，所以這裡沒有。`,
  });

  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const af = p.getByRole('form', { name: '篩選稽核紀錄' });
  await af.getByLabel('動作（開頭符合）').fill('monitoring.test_alert');
  await s.step('「動作」輸入 monitoring.test_alert', af.getByLabel('動作（開頭符合）'));
  await s.step('按「查詢」', af.getByRole('button', { name: '查詢' }), 'click');
  const audit = p.getByRole('table', { name: '稽核紀錄' });
  await expect(audit.locator('tbody tr').first()).toContainText('monitoring.test_alert', { timeout: 20_000 });
  await s.step('稽核紀錄列出每一次發送測試告警（操作者 admin01）', audit, undefined, { zoom: false, detail: '最上面 4 筆是這次的：三類各 1 次，加上「同一則再送一次」1 次（下面是之前的紀錄）。' });

  // 規則與分類
  await grafanaLogin(p);
  await p.goto(`${GRAFANA}/alerting/list`);
  await p.waitForTimeout(5000);
  await s.note('在 Grafana（依十-2 第 5～9 步登入）左側按「Alerting」→「Alert rules」', { detail: '規則在「Prometheus」→「/etc/prometheus/rules.yml」→「platform」，按 platform 展開可看到 PlatformJobFailed、NodeNotReady、HighPodCpu。' });
  await p.goto(`${PROM}/query`);
  await p.waitForTimeout(2000);
  await s.step('Prometheus 按上方「Alerts」', p.getByRole('banner').getByRole('link', { name: /^Alerts/ }).first(), 'click');
  await p.waitForTimeout(3000);
  await s.note('Prometheus「Alerts」：告警規則與目前狀態', {
    detail: '規則 PlatformJobFailed（category=job-failure）、NodeNotReady（category=node）、HighPodCpu（category=resource）。',
  });
  await s.step('按上方選單「Status」', p.getByRole('banner').locator('a, button').filter({ hasText: /^Status/ }).first(), 'click');
  await s.step('選「Rule health」', p.getByRole('menuitem', { name: /Rule health/ }), 'click');
  await p.waitForTimeout(3000);
  await s.note('Prometheus「Rule health」列出三條告警規則');
  await s.step('點「PlatformJobFailed」展開', p.getByText('PlatformJobFailed', { exact: true }).first(), 'click');
  await p.waitForTimeout(1500);
  await s.note('展開後顯示規則的條件（expr）與 category 標籤', { detail: '其他兩條（NodeNotReady：category=node、HighPodCpu：category=resource）同樣點開查看。' });
  await p.goto(`${ALERTMGR}/#/alerts`);
  await p.waitForTimeout(4000);
  await s.note('Alertmanager「Alerts」：收到的告警依標籤分組', { detail: '在 http://127.0.0.1:19093 開啟 Alertmanager（若開始前改用其他埠，網址同樣改成 http://127.0.0.1:<該埠>）。' });
  await s.step('Alertmanager 按上方「Status」', p.getByRole('link', { name: 'Status', exact: true }).first(), 'click');
  await p.waitForTimeout(3000);
  const scrollToText = (text: string) =>
    p.evaluate((t) => {
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const i = (n.textContent ?? '').indexOf(t);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i);
        const mark = document.createElement('span');
        r.insertNode(mark);
        mark.scrollIntoView({ block: 'start' });
        window.scrollBy(0, -60);
        mark.remove();
        return true;
      }
      return false;
    }, text);
  expect(await scrollToText('route:')).toBe(true);
  await s.note('Alertmanager「Status」：route 依 category 分三條發送規則', {
    detail: 'route.routes 依 category（job-failure、resource、node）各一條，各自的 receiver、group_by 與 repeat_interval 4h（同一告警群組 4 小時內不重送）。',
  });
  expect(await scrollToText('receivers:')).toBe(true);
  await s.note('「receivers」：三個發送管道', {
    detail: 'ops-email（Email）、ops-webhook（通訊軟體 Webhook）、ops-email-webhook（兩者）。設定中的密碼與 Webhook 網址由 Alertmanager 以 <secret> 顯示。',
  });
  expect(await scrollToText('inhibit_rules:')).toBe(true);
  await s.note('「inhibit_rules」：節點失聯時抑制同節點的其他警告', {
    detail: '完整設定（遮住密碼）另附於指令輸出。',
  });

  // 平台的監控工具入口
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('回平台，按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  const tools = p.getByRole('list', { name: '監控工具' });
  await expect(tools).toContainText('Mailpit');
  await tools.scrollIntoViewIfNeeded();
  await s.step('「監控工具」卡列出 Mailpit 與告警 Webhook 記錄器', tools, undefined, { zoom: false, detail: '各有「開啟」按鈕，在新分頁開啟。' });
  await s.finish();
  } finally {
    stopProm();
    stopAm();
  }
});
