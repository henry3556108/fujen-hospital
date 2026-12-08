import { expect, test } from '@playwright/test';
import { userPage } from '../e2e-acceptance/ops';
import { pageFetch, projectIdOf } from './acc-common-B';

// 組 A（第二輪）鏡頭外試參數：以 TUNE='{"project":"ZZ素材_建模","from":"ZZ素材_影像分割","name":"ZZ素材_試參-分割","patch":{"hyperparameters":{"epochs":30}}}'
// 複製既有設定、覆寫部分欄位、送出一次訓練並等它結束，印出指標。不進手冊。一次只跑一個。
test('A2 試參數', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const t = JSON.parse(process.env.TUNE || '{}');
  const user = t.user || 'pi01';
  const u = await userPage(browser, user);
  const p = u.page;
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const pid = await projectIdOf(p, t.project);
  const base = `/api/projects/${pid}/training`;
  const list = await pageFetch(p, 'GET', `${base}/settings`);
  if (t.del) {
    for (const x of (list.body as { id: number; name: string }[]).filter((x) => (t.del as string[]).includes(x.name))) {
      console.log(`[A2] 刪除設定 ${x.name}：HTTP ${(await pageFetch(p, 'DELETE', `${base}/settings/${x.id}`)).status}`);
    }
    return;
  }
  const src = (list.body as { id: number; name: string; config: Record<string, any> }[]).find((x) => x.name === t.from);
  if (!src) throw new Error(`找不到設定 ${t.from}`);
  const merge = (a: any, b: any): any => {
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return b;
    const o = { ...(a || {}) };
    for (const k of Object.keys(b)) o[k] = merge(o[k], b[k]);
    return o;
  };
  const config = merge(src.config, t.patch || {});
  delete config.executor;
  let setting = (list.body as { id: number; name: string }[]).find((x) => x.name === t.name);
  if (setting) {
    const r = await pageFetch(p, 'PUT', `${base}/settings/${setting.id}`, { name: t.name, config });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  } else {
    const r = await pageFetch(p, 'POST', `${base}/settings`, { name: t.name, config });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    setting = r.body;
  }
  if (t.noRun) { console.log(`[A2] 設定 #${setting!.id} 已存`); return; }
  const run = await pageFetch(p, 'POST', `${base}/settings/${setting!.id}/runs`, {});
  expect(run.status, JSON.stringify(run.body)).toBeLessThan(300);
  const id = run.body.id;
  console.log(`[A2] 訓練 #${id} 送出`);
  let r: any;
  for (let i = 0; i < 400; i++) {
    r = (await pageFetch(p, 'GET', `${base}/runs/${id}`)).body;
    if (['succeeded', 'failed', 'cancelled'].includes(r.status)) break;
    await p.waitForTimeout(5000);
  }
  const m = { ...r.metrics };
  for (const k of ['train', 'validation', 'test']) if (m[k]) { m[k] = { ...m[k] }; delete m[k].roc; delete m[k].confusion_matrix; }
  console.log(`[A2] 訓練 #${id} ${r.status} ${r.message || ''}\n${JSON.stringify(m).slice(0, 1500)}`);
  await u.ctx.close();
});
