import crypto from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';
import { psql } from '../e2e-acceptance/ops';
import { adminApi } from './ops-common';

// 組 A（招標逐點：一、二、三、九、十）共用小工具。只動「ZZ素材_」開頭的專案與 zz-sucai- 開頭的測試帳號。
export const MANUAL = '08-招標逐點';
/** 示範專案：獨占群組／共享群組／新增後刪除示範 */
export const PRJ_EXCL = 'ZZ素材_A獨占';
export const PRJ_SHARED = 'ZZ素材_A共享';
export const PRJ_TMP = 'ZZ素材_A刪除示範';
export const PRJ_PERM = 'ZZ素材_A權限';
/** 測試帳號（帳號名稱只能用英文小寫、數字與 . _ -，無法用「ZZ素材_」，改用 zz-sucai- 前綴） */
export const T_USER = 'zz-sucai-a1';
export const T_INIT = 'ZzSucai-Init-2026!';
// 測試帳號的密碼每次執行隨機產生，不寫進檔案
export const T_RESET = `Zz-${crypto.randomUUID().slice(0, 12)}-a1`;
export const T_SELF = `Zz-${crypto.randomUUID().slice(0, 12)}-b2`;

/** 原生下拉選單無法在截圖中展開：把 size 設成選項數，讓所有選項直接列出（只改畫面顯示，不改值） */
export async function expandSelect(sel: Locator) {
  await sel.evaluate((el) => {
    const s = el as HTMLSelectElement;
    s.setAttribute('size', String(s.options.length));
    s.style.height = 'auto';
    s.style.overflow = 'visible';
  });
}
export async function collapseSelect(sel: Locator) {
  await sel.evaluate((el) => {
    el.removeAttribute('size');
    (el as HTMLElement).style.removeProperty('height');
    (el as HTMLElement).style.removeProperty('overflow');
  });
}

export const projectId = (name: string) => psql(`select id from projects where name='${name}'`);

/** 鏡頭外：確保 ZZ素材_ 專案存在並綁定指定群組，回傳專案編號 */
export async function ensureProject(p: Page, name: string, group: string | null, description = '招標逐點素材（組 A）'): Promise<number> {
  if (!name.startsWith('ZZ素材_')) throw new Error(`只可建立 ZZ素材_ 專案：${name}`);
  let id = projectId(name);
  if (!id) {
    const r = await adminApi(p, 'POST', '/api/admin/projects', { name, description, gpu_group: group });
    if (r.status >= 300) throw new Error(`建立 ${name} 失敗：HTTP ${r.status} ${JSON.stringify(r.body)}`);
    id = projectId(name);
  }
  if (!id) throw new Error(`建立 ${name} 失敗`);
  return Number(id);
}

/** 鏡頭外：刪除 ZZ素材_ 專案（若存在） */
export async function dropProject(p: Page, name: string) {
  if (!name.startsWith('ZZ素材_')) throw new Error(`只可刪除 ZZ素材_ 專案：${name}`);
  const id = projectId(name);
  if (!id) return;
  const r = await adminApi(p, 'DELETE', `/api/admin/projects/${id}`);
  if (r.status >= 300) throw new Error(`刪除 ${name} 失敗：HTTP ${r.status}`);
}

/** 鏡頭外：經畫面建立測試帳號（若不存在） */
export async function ensureUser(p: Page, user = T_USER, pw = T_INIT) {
  if (!user.startsWith('zz-sucai-')) throw new Error(`只可建立 zz-sucai- 帳號：${user}`);
  await p.goto('/admin/users');
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toBeVisible();
  if (await table.getByRole('rowheader', { name: user, exact: true }).count()) return;
  await p.getByRole('button', { name: /新增帳號 ＋/ }).click();
  const form = p.getByRole('form', { name: '新增帳號' });
  await form.getByLabel('帳號（必填）').fill(user);
  await form.getByLabel('初始密碼（必填）').fill(pw);
  await form.getByLabel('帳號類型').selectOption('user');
  await form.getByRole('button', { name: '新增帳號' }).click();
  await expect(p.getByText(`已新增帳號「${user}」`)).toBeVisible();
}

/** 鏡頭外：經畫面刪除測試帳號（若存在） */
export async function dropUser(p: Page, user = T_USER) {
  if (!user.startsWith('zz-sucai-')) throw new Error(`只可刪除 zz-sucai- 帳號：${user}`);
  await p.goto('/admin/users');
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toBeVisible();
  const del = p.getByRole('button', { name: `刪除 ${user}`, exact: true });
  if (!(await del.count())) return;
  await del.click();
  await p.getByRole('dialog').getByRole('button', { name: '確認刪除' }).click();
  await expect(p.getByText(`已刪除帳號「${user}」`)).toBeVisible();
}

/** 鏡頭外：把測試帳號加入 ZZ素材_ 專案並設定角色 */
export async function addMember(p: Page, project: string, user: string, roleLabel: string) {
  if (!project.startsWith('ZZ素材_')) throw new Error(`只可改 ZZ素材_ 專案成員：${project}`);
  const id = projectId(project);
  if (psql(`select 1 from memberships m join users u on u.id=m.user_id where m.project_id=${id} and u.username='${user}'`)) return;
  await p.goto(`/admin/projects/${id}/members`);
  const f = p.getByRole('form', { name: '設定專案成員' });
  await f.getByLabel('帳號').selectOption({ label: user });
  await f.getByLabel('角色').selectOption({ label: roleLabel });
  const add = f.getByRole('button', { name: '加入專案' });
  if (await add.count()) {
    await add.click();
    await expect(p.getByRole('status').filter({ hasText: `已將「${user}」設定為` })).toBeVisible();
  }
}

/** 畫面時間（台北），寫進 detail 用 */
export const nowText = () =>
  new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });

/** 以指定帳密登入（測試帳號用；KIT_PASSWORDS 沒有它）。先清掉目前的登入狀態。遇到 Keycloak 要求更新密碼時回傳 'update'。 */
export async function loginAs(p: Page, user: string, pw: string): Promise<'ok' | 'update'> {
  await p.context().clearCookies();
  await p.goto('/');
  await p.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  }).catch(() => undefined);
  await p.goto('/');
  await p.getByRole('button', { name: '登入' }).click();
  await p.locator('#username').fill(user);
  await p.locator('#password').fill(pw);
  await p.locator('#kc-login').click();
  const ok = p.locator('.topbar__username');
  const upd = p.locator('#password-new');
  await expect(ok.or(upd)).toBeVisible({ timeout: 20_000 });
  return (await upd.isVisible()) ? 'update' : 'ok';
}

/** Grafana（正式機 https://192.168.1.97:3443）。密碼由執行者以環境變數 GRAFANA_PASSWORD 帶入（從 monitoring/grafana-admin 取出，不落地、不印出） */
export const GRAFANA = 'https://192.168.1.97:3443';
export const GRAFANA_PW = process.env.GRAFANA_PASSWORD || '';
export const G_DASH = 'ZZ素材_A測試儀表板';

/** kubectl port-forward 開在本機的 Prometheus／Alertmanager（只在叢集內，沒有對外網址） */
export const PROM = 'http://127.0.0.1:19090';
export const ALERTMGR = 'http://127.0.0.1:19093';
/** 讓 startScenario 建的瀏覽器環境連 127.0.0.1 時不經錄製用 proxy */
export function bypassLocal(browser: import('@playwright/test').Browser): import('@playwright/test').Browser {
  if (!process.env.PW_PROXY) return browser;
  const b = Object.create(browser) as import('@playwright/test').Browser;
  b.newContext = (o) => browser.newContext({ ...o, proxy: { server: process.env.PW_PROXY!, bypass: '127.0.0.1,localhost' } });
  return b;
}

/** 鏡頭外登入 Grafana */
export async function grafanaLogin(p: Page) {
  await p.goto(`${GRAFANA}/login`);
  await p.locator('input[name="user"]').fill('admin');
  await p.locator('input[name="password"]').fill(GRAFANA_PW);
  await p.getByRole('button', { name: /^Log in$/ }).click();
  await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
}
