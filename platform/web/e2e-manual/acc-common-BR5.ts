import { expect } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { fillStep } from './acc-common-B2';
import { rowToTop } from './acc-common-BR4';
import type { Scenario } from './kit';

// 招標逐點素材 第五輪 B 組（七、八）共用。

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * 鏡頭前：按左側「模型部署與推論服務」→ 模型清單上方「名稱關鍵字」輸入 keyword（清單只留符合的模型）→ 點模型。
 * name 是「模型名稱」；已部署的模型清單顯示部署名稱，字幕照畫面寫。回傳模型頁網址上的編號。
 */
export async function openModelByKeyword(s: Scenario, name: string, keyword: string, o: { who?: string; detail?: string; filterDetail?: string } = {}) {
  const p = s.page;
  await s.step(`${o.who ?? ''}按左側選單的「${SIDE.models}」`, sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible();
  const search = p.getByRole('search', { name: '篩選模型' });
  const total = flat(await search.getByRole('status').innerText());
  await search.getByLabel('名稱關鍵字').fill(keyword);
  const status = search.getByRole('status');
  await expect(status).toContainText('符合');
  const statusText = flat(await status.innerText());
  console.log(`[${s.opts.id}] 篩選前：${total}；篩選後：${statusText}；清單：${flat(await models.locator('tbody').innerText()).slice(0, 300)}`);
  await s.step(`模型清單上方「名稱關鍵字」輸入 ${keyword}`, search, undefined, {
    zoom: false,
    detail: o.filterDetail ?? `清單只留名稱（或部署顯示名稱）含「${keyword}」的模型，右側顯示符合與全部的模型數（本例拍攝時「${statusText}」，依實際模型數而變）；也可用「任務類型」篩選。`,
  });
  const row = models.locator('tbody tr').filter({ hasText: name }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  const link = row.getByRole('link').first();
  const shown = flat(await link.innerText()).replace(/（模型名稱：.*$/, '').trim();
  await s.step(shown === name ? `點模型「${name}」` : `點模型「${shown}」（${name}）`, link, 'click', o.detail ? { detail: o.detail } : undefined);
  await expect(p).toHaveURL(/\/models\/\d+/);
  return Number(/\/models\/(\d+)/.exec(p.url())![1]);
}

export { fillStep, rowToTop };
