import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from '@playwright/test';
import type { Scenario } from './kit';
import { psql } from '../e2e-acceptance/ops';
import { sideNav } from '../e2e-acceptance/helpers';
import { apiAs, assistantCount, waitReply, type Api } from './llm-common';

// 組 D（八 大型語言模型、十一 系統與權限管理／FHIR）招標逐點素材共用小工具。
// 只建立、只刪除「ZZ素材_」開頭的專案與資料。Token 只在記憶體，寫檔一律以 *** 取代。

export const MANUAL = '08-招標逐點';
export const LLM_PROJECT = 'ZZ素材_LLM';
export const FHIR_PROJECT = 'ZZ素材_FHIR';
export const DATA = process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料';
export const ZZ = `${DATA}/zz素材`;
export const EVID = '/home/manager/fujen-prod/manual/evidence';
/** shell 端打平台用目前主機 IP（run.sh 設 GATEWAY）；瀏覽器網址列顯示 .97 */
export const GW = (process.env.GATEWAY || 'https://192.168.1.97').replace(/\/$/, '');
export const KC = (process.env.KEYCLOAK || 'https://192.168.1.97:9443').replace(/\/$/, '');

type Member = [string, string, string[]];
export const LLM_MEMBERS: Member[] = [
  ['ra01', 'research_assistant', ['project', 'training', 'labeling', 'coding', 'prediction']],
  ['ca01', 'coder_assistant', ['project', 'training', 'coding', 'prediction']],
  ['md01', 'medical_doctor', ['project', 'labeling', 'prediction']],
  ['vw01', 'viewer', ['project', 'prediction']],
];

export const projectIdOf = (name: string) => Number(psql(`select id from projects where name='${name}'`)) || 0;

/** 確保 ZZ素材_ 專案存在並設定成員（admin01 的網頁身分） */
export async function ensureZZProject(browser: Browser, name: string, description: string, members: Member[] = []) {
  if (!name.startsWith('ZZ素材_')) throw new Error('只能建立 ZZ素材_ 開頭的專案');
  const admin = await apiAs(browser, 'admin01');
  try {
    if (!projectIdOf(name)) {
      const r = await admin.call('POST', '/api/admin/projects', { name, description });
      if (r.status >= 300) throw new Error(`建立專案 ${name} 失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
    const pid = projectIdOf(name);
    for (const [user, role, permissions] of members) {
      const uid = Number(psql(`select id from users where username='${user}'`));
      const r = await admin.call('PUT', `/api/admin/projects/${pid}/members/${uid}`, { role, permissions });
      if (r.status >= 300) throw new Error(`設定成員 ${user} 失敗：HTTP ${r.status}`);
    }
    return pid;
  } finally {
    await admin.close();
  }
}

/** 以帳號的網頁身分取 Authorization（只在記憶體） */
export async function withApi<T>(browser: Browser, user: string, fn: (a: Api) => Promise<T>): Promise<T> {
  const a = await apiAs(browser, user);
  try {
    return await fn(a);
  } finally {
    await a.close();
  }
}

/** 取得目前 Authorization header 的值（"Bearer …"）；不印出 */
export async function bearerOf(a: Api): Promise<string> {
  // apiAs 內部的 auth 沒有匯出：重新攔一次網頁送出的請求
  const req = a.page.waitForRequest((r) => /\/api\//.test(r.url()) && !!r.headers()['authorization'], { timeout: 30_000 });
  await a.page.reload();
  return (await req).headers()['authorization'];
}

const mask = (text: string, secrets: string[]) => secrets.filter(Boolean).reduce((t, s) => t.split(s).join('***'), text);

/**
 * 執行 curl。authHeader（例如 "Authorization: Bearer xxx"）經 stdin 傳入（-H @-），不出現在程式參數與輸出。
 * 回傳顯示用指令（Token 以 *** 取代）與輸出。
 */
export function curl(args: string[], authHeader?: string, opts: { stdinData?: string } = {}) {
  const real = authHeader ? ['-H', '@-', ...args] : args;
  const out = execFileSync('curl', real, { input: authHeader ? authHeader + '\n' : opts.stdinData, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  const token = authHeader?.replace(/^[^:]+:\s*(Bearer\s+)?/i, '') ?? '';
  const shown = ['curl', ...args.map((x) => x.replace(/\n/g, '\\n')).map((x) => (/[\s"'&|?*$\\]/.test(x) ? `'${x}'` : x))].join(' ');
  const display = authHeader ? shown.replace(/^curl /, `curl -H 'Authorization: Bearer ***' `) : shown;
  return { display, out: mask(out, [token]) };
}

/** 寫 C 類素材：第一行主機與時間，之後每段「$ 指令」與完整輸出 */
export function writeEvidence(rel: string, blocks: { cmd: string; out: string; note?: string }[], secrets: string[] = []) {
  const file = path.join(EVID, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const ip = execSync("ip -4 -o addr show enp4s0 | awk '{print $4}' | cut -d/ -f1 | head -1", { encoding: 'utf8' }).trim();
  const head = `# 主機 ${os.hostname()}（${ip}），時間 ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC（台北 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}）`;
  const body = blocks.map((b) => `${b.note ? `# ${b.note}\n` : ''}$ ${b.cmd}\n${b.out.replace(/\s+$/, '')}\n`).join('\n');
  fs.writeFileSync(file, mask(`${head}\n${body}`, secrets));
  return file;
}

// ---------------------------------------------------------------- 八（LLM）共用

/** 八-1／八-4 測試模型：小模型，只取 Q4_K_M 與 Q8_0（約 250 MB），做完刪除並移出白名單 */
export const ZZ_REPO = 'unsloth/SmolLM2-135M-Instruct-GGUF';
export const ZZ_MODEL = 'SmolLM2-135M-Instruct-GGUF';
export const ZZ_FILES = '*Q4_K_M.gguf *Q8_0.gguf';
export const P_PERSONAL = 'ZZ素材_出院衛教（個人）';
export const P_PUBLIC = 'ZZ素材_院內問答（公開）';
export const KB_D = 'ZZ素材_院內規定';
export const RAG_DIR = `${ZZ}/rag/docs`;
export const RAG_FILES = ['zz_vaccine.pdf', 'zz_discharge.docx', 'zz_visiting_rules.txt', 'zz_parking.csv', 'zz_pharmacy.json', 'zz_health_check.html'];

type Named = { id: number; name: string; title?: string; status?: string; installed?: boolean; kb_id?: number | null };

/** 鏡頭外：把測試模型清掉（刪檔、駁回待審申請、移出白名單） */
export async function cleanZZModel(browser: Browser, pid: number) {
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm/models`;
    const m = (await a.get<Named[]>(`${base}/catalog`)).find((x) => x.name === ZZ_MODEL);
    if ((m as { loaded?: boolean } | undefined)?.loaded) console.log(`[D] 卸載模型 → ${(await a.call('POST', `${base}/${ZZ_MODEL}/unload`, {})).status}`);
    if (m?.installed) console.log(`[D] 刪除模型 → ${(await a.call('DELETE', `${base}/${ZZ_MODEL}`)).status}`);
    for (const d of (await a.get<Named[]>('/api/admin/llm/downloads')).filter((x) => x.name === ZZ_MODEL && x.status === 'pending')) {
      await a.call('POST', `/api/admin/llm/downloads/${d.id}/reject`, {});
    }
    if (m) console.log(`[D] 移出白名單 → ${(await a.call('DELETE', `/api/admin/llm/whitelist/${ZZ_MODEL}`)).status}`);
  });
}

export async function cleanPrompts(browser: Browser, pid: number, titles: string[]) {
  for (const user of ['ra01', 'admin01']) {
    await withApi(browser, user, async (a) => {
      for (const p of (await a.get<Named[]>(`/api/projects/${pid}/llm/prompts`)).filter((x) => titles.includes(x.title ?? ''))) {
        await a.call('DELETE', `/api/projects/${pid}/llm/prompts/${p.id}`);
      }
    });
  }
}

/** 鏡頭外：刪掉同名知識庫（與使用它的服務） */
export async function cleanKb(browser: Browser, pid: number) {
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm`;
    for (const k of (await a.get<Named[]>(`${base}/knowledge-bases`)).filter((x) => x.name === KB_D)) {
      for (const sv of (await a.get<Named[]>(`${base}/services`)).filter((x) => x.kb_id === k.id)) await a.call('DELETE', `${base}/services/${sv.id}`);
      console.log(`[D] 刪除知識庫 ${KB_D} → ${(await a.call('DELETE', `${base}/knowledge-bases/${k.id}`)).status}`);
    }
  });
}

/** 在 Playground 送出一題並等回覆；回傳該則回覆 */
export async function ask(s: Scenario, p: Page, q: string, caption = '按「送出」') {
  const input = p.getByLabel('訊息', { exact: true });
  await s.step(`輸入問題：${q}`.slice(0, 30), input, { fill: q });
  const before = await assistantCount(p);
  await s.step(caption, p.getByRole('button', { name: '送出', exact: true }), 'click');
  let reply: Awaited<ReturnType<typeof waitReply>> | null = null;
  await s.wait('模型回覆', async () => {
    reply = await waitReply(p, before);
  }, { manual: false });
  await reply!.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  return reply!;
}

/** 鏡頭外：測試模型加入白名單、申請、核准、下載，等到已下載（admin01 網頁身分；DNS 偶爾失敗時重試） */
export async function prepareZZModel(browser: Browser, pid: number) {
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm/models`;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let m = (await a.get<Named[]>(`${base}/catalog`)).find((x) => x.name === ZZ_MODEL);
    if (!m) {
      let seen: Record<string, unknown> | null = null;
      for (let i = 0; i < 6 && !seen; i++) {
        const r = await a.call<Record<string, unknown>>('POST', '/api/admin/llm/whitelist/inspect', { repo: ZZ_REPO, token: null, files: ZZ_FILES.split(' ') });
        if (r.status < 300) seen = r.body;
        else { console.log(`[D] inspect HTTP ${r.status}，35 秒後重試`); await sleep(35_000); }
      }
      if (!seen) throw new Error('檢查模型一直失敗');
      const r = await a.call('POST', '/api/admin/llm/whitelist', {
        name: ZZ_MODEL, source: seen.source, repo: seen.repo, revision: seen.commit, sha256: seen.sha256,
        requires_token: seen.gated, has_remote_code: seen.has_remote_code, files: ZZ_FILES.split(' '),
      });
      if (r.status >= 300) throw new Error(`加入白名單失敗 HTTP ${r.status} ${JSON.stringify(r.body)}`);
      m = (await a.get<Named[]>(`${base}/catalog`)).find((x) => x.name === ZZ_MODEL);
    }
    if (m?.installed) return;
    let d = (await a.get<Named[]>('/api/admin/llm/downloads')).find((x) => x.name === ZZ_MODEL && ['pending', 'approved', 'downloading'].includes(x.status ?? ''));
    if (!d) d = (await a.call<Named>('POST', `${base}/downloads`, { name: ZZ_MODEL })).body;
    if (d.status === 'pending') await a.call('POST', `/api/admin/llm/downloads/${d.id}/approve`, {});
    for (let i = 0; i < 40; i++) {
      const cur = (await a.get<Named[]>(`${base}/catalog`)).find((x) => x.name === ZZ_MODEL);
      if (cur?.installed) return;
      const dd = (await a.get<Named[]>('/api/admin/llm/downloads')).find((x) => x.id === d!.id);
      if (dd?.status === 'approved') {
        const r = await a.call('POST', `${base}/downloads/${d.id}/execute`, { token: null });
        console.log(`[D] 執行下載 → HTTP ${r.status}`);
      }
      await sleep(30_000);
    }
    throw new Error('測試模型下載逾時');
  });
}

// ---------------------------------------------------------------- 十一（FHIR）共用

export const FHIR_DATA = `${ZZ}/fhir/data`;
export const FHIR_MEMBERS: Member[] = [['ra01', 'research_assistant', ['project', 'training', 'labeling', 'coding', 'prediction']]];
/** SQL 來源：平台 API 容器內建的 SQLite 記憶體資料庫，查詢本身產生 3 筆合成病人（不連院內或平台資料庫） */
export const SQL_DSN = 'sqlite://';
export const SQL_QUERY =
  "SELECT 'SYN-ZZ-0001' AS patient_id, 'ZZTEST' AS family_name, 'ALPHA' AS given_name, 'F' AS sex, '1970-01-01' AS birth_date, '+886-2-0000-0001' AS phone " +
  "UNION ALL SELECT 'SYN-ZZ-0002', 'ZZTEST', 'BETA', 'M', '1975-02-02', '+886-2-0000-0002' " +
  "UNION ALL SELECT 'SYN-ZZ-0003', 'ZZTEST', 'GAMMA', 'F', '1980-03-03', '+886-2-0000-0003'";
export const SRC = {
  sql: 'ZZ素材_病人SQL',
  csv: 'ZZ素材_門診CSV',
  hl7: 'ZZ素材_入院HL7',
  json: 'ZZ素材_檢驗JSON',
  hl7Bad: 'ZZ素材_入院HL7_含錯誤',
};
export const RULES = ['hl7v2-adt', 'csv-encounter', 'json-lab-observation', 'sql-patient'];

export type FhirObj = { id: number; name: string; kind?: string; builtin?: string | null; status?: string };

/** 鏡頭外（admin01）：確保 ZZ素材_FHIR 存在，回傳 pid */
export const ensureFhirZZ = (browser: Browser) => ensureZZProject(browser, FHIR_PROJECT, '招標逐點素材：HL7 FHIR（組 D）', FHIR_MEMBERS);

/** 鏡頭外：刪掉本租戶（ZZ素材_FHIR）裡名稱在 names 內的來源 */
export async function deleteSources(a: Api, pid: number, names: string[]) {
  for (const s of (await a.get<FhirObj[]>(`/api/projects/${pid}/fhir/sources`)).filter((x) => names.includes(x.name))) {
    await a.call('DELETE', `/api/projects/${pid}/fhir/sources/${s.id}`);
  }
}

/** 鏡頭外：確保內建規則已加入，回傳 規則名稱→編號 */
export async function ensureRules(a: Api, pid: number, names: string[]) {
  const base = `/api/projects/${pid}/fhir/mappings`;
  const have = await a.get<FhirObj[]>(base);
  for (const n of names) if (!have.some((m) => m.name === n || m.builtin === n)) await a.call('POST', base, { builtin: n });
  const out: Record<string, number> = {};
  for (const m of await a.get<FhirObj[]>(base)) out[m.builtin ?? m.name] = m.id;
  return out;
}

/** 鏡頭外：新增來源（同名先刪），回傳來源編號 */
export async function addSource(a: Api, pid: number, name: string, kind: string, file?: string, config?: Record<string, unknown>) {
  await deleteSources(a, pid, [name]);
  const body = kind === 'sql' ? { name, kind, config } : { name, kind, content: fs.readFileSync(file!, 'utf8') };
  const r = await a.call<FhirObj>('POST', `/api/projects/${pid}/fhir/sources`, body);
  if (r.status >= 300) throw new Error(`新增來源 ${name} 失敗 HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}

export async function runEtl(a: Api, pid: number, sourceId: number, mappingId: number) {
  return a.call<Record<string, unknown>>('POST', `/api/projects/${pid}/fhir/runs`, { source_id: sourceId, mapping_id: mappingId });
}

/** 鏡頭外：讓 ZZ素材_FHIR 有 Patient、Encounter、Observation（HL7 入院 20 則、CSV 門診 20 筆、JSON 檢驗 20 筆） */
export async function ensureFhirData(browser: Browser) {
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', async (a) => {
    const sum = await a.get<Record<string, unknown>>(`/api/projects/${pid}/fhir/summary`);
    const counts = JSON.stringify(sum);
    console.log(`[D] ZZ素材_FHIR summary：${counts}`);
    const rules = await ensureRules(a, pid, RULES);
    const srcs = await a.get<FhirObj[]>(`/api/projects/${pid}/fhir/sources`);
    const need = (n: string) => !srcs.some((s) => s.name === n);
    if (need(SRC.hl7)) await runEtl(a, pid, await addSource(a, pid, SRC.hl7, 'hl7v2', `${FHIR_DATA}/zz_adt_20.hl7`), rules['hl7v2-adt']);
    if (need(SRC.csv)) await runEtl(a, pid, await addSource(a, pid, SRC.csv, 'csv', `${FHIR_DATA}/zz_encounters.csv`), rules['csv-encounter']);
    if (need(SRC.json)) await runEtl(a, pid, await addSource(a, pid, SRC.json, 'json', `${FHIR_DATA}/zz_labs.json`), rules['json-lab-observation']);
  });
  return pid;
}

/** 管理後台 → HL7 FHIR 醫療資料交換 → 選租戶 ZZ素材_FHIR →（可選）分頁 */
export async function openFhir(s: Scenario, p: Page, tab?: string) {
  const { expect } = await import('@playwright/test');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「HL7 FHIR 醫療資料交換」', sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }), 'click');
  const tenant = p.locator('#fhir-tenant');
  await expect(tenant).toBeVisible();
  if ((await tenant.locator('option:checked').innerText()).trim() !== FHIR_PROJECT) {
    await s.step(`「租戶專案」選 ${FHIR_PROJECT}`, tenant, { select: { label: FHIR_PROJECT } }, { detail: '每個專案是一個獨立的 FHIR 租戶。' });
  }
  await expect(p.getByText(`目前租戶：${FHIR_PROJECT}`)).toBeVisible();
  if (tab) await s.step(`按「${tab}」分頁`, p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: tab, exact: true }), 'click');
}

// ---------------------------------------------------------------- 告警通知（十-4、十一-9）

/** Mailpit（告警信收件匣）與告警 Webhook 記錄器。帳號 ops，密碼由執行者以環境變數 MONITOR_UI_PASSWORD 帶入
 *（從 Secret monitoring/monitoring-ui-password 取出，不落地、不印出）。 */
export const MAILPIT = 'https://192.168.1.97:8025';
export const HOOKLOG = 'https://192.168.1.97:8026';
const MON_PW = process.env.MONITOR_UI_PASSWORD || '';

/** 瀏覽器連 Mailpit／Webhook 記錄器時自動帶 Basic 認證（不出現在畫面上） */
export async function monitorAuth(p: Page) {
  if (!MON_PW) throw new Error('請以環境變數 MONITOR_UI_PASSWORD 帶入 Mailpit／Webhook 記錄器密碼');
  const basic = 'Basic ' + Buffer.from(`ops:${MON_PW}`).toString('base64');
  for (const base of [MAILPIT, HOOKLOG]) {
    await p.route(`${base}/**`, (route) => route.continue({ headers: { ...route.request().headers(), authorization: basic } }));
  }
}

/** Node 端查 Mailpit API（回傳 JSON） */
export async function mailpitSearch(query: string): Promise<{ total: number; messages: { ID: string; Subject: string; Created: string }[] }> {
  const basic = 'Basic ' + Buffer.from(`ops:${MON_PW}`).toString('base64');
  const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(query)}&limit=20`, { headers: { authorization: basic } });
  return (await r.json()) as never;
}

/** Node 端查 Webhook 記錄器收到的訊息 */
export async function hookMessages(): Promise<{ received_at: string; path: string; source: string; summary: string }[]> {
  const basic = 'Basic ' + Buffer.from(`ops:${MON_PW}`).toString('base64');
  const r = await fetch(`${HOOKLOG}/api/messages`, { headers: { authorization: basic } });
  const j = (await r.json()) as unknown;
  return (Array.isArray(j) ? j : ((j as { messages?: unknown[] }).messages ?? [])) as never;
}
