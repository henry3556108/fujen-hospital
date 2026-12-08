import type { Page } from '@playwright/test';
import type { Scenario } from './kit';
import { pageFetch, projectIdOf } from './acc-common-B';

// 組 A2 第六輪：每點開頭的「開始前」與鏡頭外清理（只刪 ZZ素材_ 的同名舊設定）。

/** 「開始前」：帳號與專案一行，其餘為事前準備、範例檔 */
export function prep(s: Scenario, role: string, project: string, extra: string[] = []) {
  const who = `以 **${role}** 登入；頂端「目前專案」選 **${project}**。`;
  s.section('開始前', [who, ...extra].map((l) => `- ${l}`).join('\n'));
}

/** 鏡頭外：刪掉上次重拍留下的同名訓練設定（不改名保留，避免留下 -舊NN） */
export async function dropSettings(p: Page, project: string, names: string[], tag: string) {
  const pid = await projectIdOf(p, project);
  const api = `/api/projects/${pid}/training/settings`;
  const all = (await pageFetch(p, 'GET', api)).body as { id: number; name: string }[];
  for (const o of all.filter((x) => names.includes(x.name))) {
    const r = await pageFetch(p, 'DELETE', `${api}/${o.id}`);
    console.log(`[${tag}] 鏡頭外刪除舊設定 #${o.id}「${o.name}」：HTTP ${r.status}`);
  }
}

/** 影像資料夾要先匯入時的說明（照四-2 的網頁匯入） */
export const IMPORT_DIR = (dir: string, what: string) =>
  `專案裡還沒有${what}時，照四-2 的網頁匯入：「數據管理」→「匯入資料」→「從電腦上傳」→「加入資料夾」選 \`${dir}\` → 確認預檢結果 →「開始上傳（N 個檔案，分 M 批）」。`;
/** ZZ素材_建模 的影像與資料集來源（五-6、六-*） */
export const C_PREP_IMG = `本專案的影像是 20 個合成胸部研究（影像編號 ZZC0001～ZZC0020、病歷號 ZZC-0001～ZZC-0020）。範例檔（隨手冊交付）：\`範例檔/五-6/影像DICOM/\`。`;
export const C_PREP_TAB = '結構式資料集 **ZZ素材_門診資料**：範例檔（隨手冊交付）`範例檔/六-2/門診資料.csv`（100 位合成病人、12 個欄位）；專案裡還沒有這份資料集時，照四-5 第 1～5、9、11 步上傳（不要勾「必填」），「資料集名稱」填 ZZ素材_門診資料。';
