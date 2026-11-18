import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { psql } from '../e2e-acceptance/ops';

// OPS 情境（F1、F2、G1～G4、V1）共用：示範租戶專案與 FHIR 來源檔。

export const FHIR_PROJECT = '手冊-FHIR資料交換';
const SAMPLE = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/synth/clinical`;
/** 每個頁面最近一次看到的 Authorization（只放記憶體，不印出、不落地） */
const seen = new WeakMap<Page, string>();
const watching = new WeakSet<Page>();

/**
 * 從已登入的瀏覽器攔帶 Authorization 的平台 API 請求，取出 Bearer token。
 * 正式機關閉 password grant，鏡頭外前置一律用這個方式呼叫 API。第一次呼叫時開始監聽，之後沿用最近一次看到的 token；
 * 還沒看過時重新載入目前頁面（不在 /admin 底下時改開 /admin）。
 */
export async function browserToken(page: Page): Promise<string> {
  if (!watching.has(page)) {
    watching.add(page);
    page.on('request', (r) => {
      const h = r.headers()['authorization'];
      if (h && /\/api\//.test(r.url())) seen.set(page, h);
    });
  }
  if (!seen.get(page)) {
    const req = page.waitForRequest((r) => /\/api\//.test(r.url()) && !!r.headers()['authorization'], { timeout: 30_000 });
    if (/\/admin/.test(page.url())) await page.reload();
    else await page.goto('/admin');
    seen.set(page, (await req).headers()['authorization']);
  }
  return String(seen.get(page)).replace(/^Bearer\s+/i, '');
}

/** 以瀏覽器取得的 token 呼叫平台 API（鏡頭外前置）；回傳 HTTP 狀態與 JSON（若有） */
export async function adminApi(page: Page, method: string, url: string, data?: unknown): Promise<{ status: number; body: unknown }> {
  const token = await browserToken(page);
  const res = await page.request.fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    data: data === undefined ? undefined : JSON.stringify(data),
    failOnStatusCode: false,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status(), body };
}

/** 確保示範租戶專案存在（沒有就用 admin01 的瀏覽器身分建立），回傳專案編號 */
export async function ensureFhirProject(page: Page): Promise<number> {
  let id = psql(`select id from projects where name='${FHIR_PROJECT}'`);
  if (!id) {
    const r = await adminApi(page, 'POST', '/api/admin/projects', { name: FHIR_PROJECT, description: '操作手冊 FHIR 示範租戶' });
    if (r.status >= 300) throw new Error(`建立示範租戶專案失敗：HTTP ${r.status}`);
    id = psql(`select id from projects where name='${FHIR_PROJECT}'`);
    await page.reload();
  }
  if (!id) throw new Error('建立示範租戶專案失敗');
  return Number(id);
}

/** 準備來源檔（HL7 20 則合併、含錯誤訊息的 HL7、CSV、JSON），放在本次輸出資料夾 */
export function fhirData() {
  const dir = path.resolve(process.env.MANUAL_OUT || 'test-results/manual', 'fhir-data');
  fs.mkdirSync(dir, { recursive: true });
  const read = (f: string) => fs.readFileSync(path.join(SAMPLE, f), 'utf8').replace(/[\r\n]+$/, '');
  const hl7s = fs
    .readdirSync(path.join(SAMPLE, 'hl7'))
    .filter((f) => f.endsWith('.hl7'))
    .sort()
    .map((f) => read(`hl7/${f}`));
  const bad = [read('hl7/adt_a01_0001.hl7'), ...fs.readdirSync(path.join(SAMPLE, 'invalid')).sort().map((f) => read(`invalid/${f}`))];
  const out = {
    hl7: path.join(dir, '入院訊息-20則.hl7'),
    hl7Bad: path.join(dir, '入院訊息-有錯誤.hl7'),
    csv: path.join(dir, '門診紀錄.csv'),
    json: path.join(dir, '檢驗結果.json'),
  };
  fs.writeFileSync(out.hl7, hl7s.join('\r\n') + '\r\n');
  fs.writeFileSync(out.hl7Bad, bad.join('\r\n') + '\r\n');
  fs.copyFileSync(path.join(SAMPLE, 'encounters.csv'), out.csv);
  fs.copyFileSync(path.join(SAMPLE, 'labs.json'), out.json);
  return out;
}

/** 模擬外部系統在 60 秒內大量查詢示範租戶（只讀 GET），觸發流量告警；回傳 HTTP 狀態碼統計 */
export async function fhirBurst(page: Page, projectId: number, n = 140): Promise<string> {
  const token = await browserToken(page);
  const gw = process.env.GATEWAY || '';
  const counts: Record<number, number> = {};
  for (let i = 0; i < n; i++) {
    const r = await page.request.get(`${gw}/fhir/projects/${projectId}/Patient?_count=1`, {
      headers: { Authorization: `Bearer ${token}` },
      failOnStatusCode: false,
    });
    counts[r.status()] = (counts[r.status()] ?? 0) + 1;
  }
  return Object.entries(counts)
    .map(([k, v]) => `${v} 次 HTTP ${k}`)
    .join('、');
}
