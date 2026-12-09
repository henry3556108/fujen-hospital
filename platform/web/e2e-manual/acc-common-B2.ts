// 招標逐點素材 第二輪 B 組（七、八）共用：固定用哪一個模型（模型清單上同名的訓練有好幾次，一律寫出 -runNN）。
// 第五輪：影像分類改用五-4 的訓練 #90（ZZ素材_診斷-影像編號_12031945 資料集，測試集 AUC 0.92）；原 run36 停止部署
export const CLS_MODEL = 'ZZ素材_影像分類_不寫程式_12032009-run90';
export const CLS_RUN = 90;
export const DET_MODEL = 'ZZ素材_物件偵測-run37';
export const TCLS_MODEL = 'ZZ素材_結構式分類-run34';
/** 模型結果不理想時寫在片段「說明」 */
export const SMALL_DATA_NOTE = '本節示範推論流程與結果的顯示方式；依附件冊第 3 節，模型預測正確率不列入驗收條件。';

import { expect } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import type { Scenario } from './kit';

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * 鏡頭前：模型部署與推論服務 → 點模型 name（name 是「模型名稱」，例如 ZZ素材_影像分類-run36）。
 * 已部署的模型在清單上顯示部署名稱，下面一行「（模型名稱：…）」；字幕照畫面寫。回傳模型編號。
 */
export async function openModelB(s: Scenario, name: string, detail?: string) {
  const p = s.page;
  await s.step('按左側選單的「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible();
  const row = models.locator('tbody tr').filter({ hasText: name }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  // 第四輪：把該列捲到畫面最上方（上方其他模型列捲出畫面）；列在頁尾附近時先在頁面最下方暫時補空白，點完再移除
  await row.evaluate((el) => {
    document.body.style.setProperty('padding-bottom', '100vh');
    el.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -70);
  });
  await p.waitForTimeout(300);
  const link = row.getByRole('link').first();
  const shown = flat(await link.innerText()).replace(/（模型名稱：.*$/, '').trim();
  console.log(`[${s.opts.id}] 模型列：${flat(await row.innerText())}`);
  await s.step(shown === name ? `點模型「${name}」` : `點模型「${shown}」（${name}）`, link, 'click', detail ? { detail } : undefined);
  await expect(p).toHaveURL(/\/models\/\d+/);
  await p.evaluate(() => document.body.style.removeProperty('padding-bottom')).catch(() => undefined);
  return Number(/\/models\/(\d+)/.exec(p.url())![1]);
}

// ---------------------------------------------------------------- 八（LLM）第二輪
import type { Browser } from '@playwright/test';
import { withApi } from './acc-common-D';

/** 八-1 下載示範的小模型：只取 Q5_K_M 一個檔（約 869 MB，< 1 GB；下載超過 20 秒才看得到「下載中」進度），做完刪除並移出白名單 */
export const DL_REPO = 'unsloth/Llama-3.2-1B-Instruct-GGUF';
export const DL_MODEL = 'Llama-3.2-1B-Instruct-GGUF';
export const DL_FILES = '*Q5_K_M.gguf';
/** 八-1 外部模型示範：主機上的本機假 OpenAI 相容服務（只回固定字串） */
export const EXT_NAME = 'ZZ-sucai-demo-openai';
export const EXT_URL = 'http://192.168.1.97:18111/v1';
export const EXT_REMOTE = 'zz-demo-chat';
/** 八-4 示範載入設定用的已下載小模型（不動預設模型 gemma-3-4b-it 的設定） */
export const LOAD_MODEL = 'gemma-3-270m-it-GGUF';

type Named = { id: number; name: string; status?: string; installed?: boolean; loaded?: boolean };

/** 鏡頭外：把指定測試模型清掉（卸載、刪檔、駁回待審申請與新增申請、移出白名單） */
export async function cleanModel(browser: Browser, pid: number, name: string) {
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm/models`;
    const m = (await a.get<Named[]>(`${base}/catalog`)).find((x) => x.name === name);
    if (m?.loaded) console.log(`[B2] 卸載 ${name} → ${(await a.call('POST', `${base}/${name}/unload`, {})).status}`);
    if (m?.installed) console.log(`[B2] 刪除 ${name} → ${(await a.call('DELETE', `${base}/${name}`)).status}`);
    for (const d of (await a.get<Named[]>('/api/admin/llm/downloads')).filter((x) => x.name === name && ['pending', 'approved'].includes(x.status ?? ''))) {
      await a.call('POST', `/api/admin/llm/downloads/${d.id}/reject`, {});
    }
    for (const x of (await a.get<Named[]>('/api/admin/llm/proposals')).filter((y) => y.name === name && y.status === 'pending')) {
      await a.call('POST', `/api/admin/llm/proposals/${x.id}/reject`, {});
    }
    if (m) console.log(`[B2] 移出白名單 ${name} → ${(await a.call('DELETE', `/api/admin/llm/whitelist/${name}`)).status}`);
  });
}

/** 鏡頭外：刪掉外部模型 */
export async function cleanExternal(browser: Browser, name: string) {
  await withApi(browser, 'admin01', async (a) => {
    const r = await a.call('DELETE', `/api/admin/llm/external-models/${encodeURIComponent(name)}`);
    console.log(`[B2] 刪除外部模型 ${name} → ${r.status}`);
  });
}

import type { Locator, Page } from '@playwright/test';
import { assistantCount, waitReply } from './llm-common';

/** Playground 送出一題：先把問題填進輸入框，再截「輸入問題後按「送出」」（截圖看得到問題文字），等回覆並捲到回覆底部 */
export async function askB(s: Scenario, p: Page, q: string, caption = '輸入問題後按「送出」') {
  const composer = p.getByRole('form', { name: '送出訊息' });
  await p.getByLabel('訊息', { exact: true }).fill(q);
  await s.step(caption, composer, undefined, { detail: `問題：「${q}」` });
  const before = await assistantCount(p);
  await p.getByRole('button', { name: '送出', exact: true }).click();
  const reply = await waitReply(p, before);
  await reply.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  return reply;
}

/** 先填好欄位再截圖：截圖看得到填入的值（kit 的 { fill } 是先截圖後輸入） */
export async function fillStep(s: Scenario, caption: string, loc: Locator, value: string, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().fill(value);
  await loc.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, o);
}
