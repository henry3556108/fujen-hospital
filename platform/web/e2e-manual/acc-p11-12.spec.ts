import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { MANUAL, sh, term } from './acc-common-CR3';
import { before } from './acc-common-CR6';
import { startScenario } from './kit';

// 招標十一-12：自動化測試腳本與轉換精確度測試（給資訊人員；記憶體資料庫，不連正式環境資料）。
// 讀者照手冊做：在平台原始碼的 platform/api 目錄 uv sync（第一次）→ uv run pytest tests/fhir -q。
// 本機不動原始碼目錄的環境：把平台原始碼的 api、libs、acceptance 複製到 ~/demo/platform 再執行（終端機顯示的就是這個目錄）。
// 壓力測試 fhir_loadtest.py 只看 --help，不執行（須經院方同意後於約定時段執行）。
const SRC = '/home/manager/fujen-hospital/platform';
const DEMO = '/home/manager/demo/platform';
test('P11-12 自動化測試腳本與精確度測試', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  // 鏡頭外：複製原始碼（不含 .venv），讓 uv sync 從頭建立環境
  fs.mkdirSync(DEMO, { recursive: true });
  sh(`rsync -a --delete --exclude .venv --exclude __pycache__ --exclude .pytest_cache ${SRC}/api ${SRC}/libs ${SRC}/acceptance ${DEMO}/`);
  fs.rmSync(`${DEMO}/api/.venv`, { recursive: true, force: true });
  const s = await startScenario(browser, { id: 'P11-12', title: '自動化測試腳本與轉換精確度測試', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '本節是給資訊人員的指令，在平台主機（或任何裝了 Python 3 與 uv 的電腦）的終端機執行，不必登入網頁。',
      '需要平台原始碼（隨平台交付）中的 `platform/api`、`platform/libs`、`platform/acceptance` 三個資料夾，以及 uv（Python 套件管理工具）。本例把這三個資料夾複製到 `~/demo/platform` 後執行。',
      '第一次執行先在 `platform/api` 目錄執行 `uv sync` 建立 Python 環境（之後不必再做）。',
    ],
  });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const API = `${DEMO}/api`;
  const c0 = 'uv sync 2>&1 | tail -3';
  const o0 = sh(c0, { cwd: API });
  const c1 = 'ls tests/fhir/ ../acceptance/test_tc_c03.py ../acceptance/scripts/fhir_loadtest.py';
  const o1 = sh(c1, { cwd: API });
  const c2 = 'uv run python ../acceptance/scripts/fhir_loadtest.py --help';
  const o2 = sh(c2, { cwd: API });
  expect(o2).toContain('usage');
  await term(s, '建立 Python 環境，列出測試腳本與壓測腳本的參數', [{ cmd: c0, out: o0 }, { cmd: c1, out: o1 }, { cmd: c2, out: o2 }], {
    cwd: '~/demo/platform/api',
    back: '/admin',
    detail: `在 platform/api 目錄依序執行：${c0}（第一次建立環境，只列最後 3 行）；${c1}；${c2}。tests/fhir/：資料轉換（HL7 V2 解析、對應規則、來源讀取、資源驗證、轉換流程）的自動化測試；acceptance/test_tc_c03.py：經 API Gateway 的 FHIR 驗收測試；acceptance/scripts/fhir_loadtest.py：FHIR 壓測與可用性檢測，--help 列出參數（API Gateway 網址、專案編號、總請求數、併發數、報告輸出資料夾）與登入方式（環境變數 FHIR_TOKEN 帶平台「API 存取權杖」）。壓力測試會對正式環境送出大量請求，須經院方同意後於約定時段執行，本手冊未執行。`,
  });
  const c3 = 'uv run pytest tests/fhir -q -rs';
  const o3 = sh(c3, { cwd: API }).replace(/\x1b\[[0-9;]*m/g, '');
  const passed = /(\d+) passed/.exec(o3)?.[1];
  const skipped = /(\d+) skipped/.exec(o3)?.[1];
  const failed = /(\d+) failed/.exec(o3)?.[1];
  console.log(`[P11-12] ${o3.trim().split('\n').at(-1)}`);
  expect(passed).toBeTruthy();
  expect(failed).toBeFalsy();
  await term(s, `資料轉換精確度測試：例如 ${passed} 項通過${skipped ? `、${skipped} 項略過` : ''}、0 項失敗（項目數以實際輸出為準）`, [{ cmd: c3, out: o3 }], {
    cwd: '~/demo/platform/api',
    back: '/admin',
    detail: `在 platform/api 目錄執行 ${c3}（-rs 列出略過的項目與原因）。使用記憶體資料庫，不連正式環境資料。${skipped ? `略過的 ${skipped} 項是要連實際外部服務的測試（SQL Server、MySQL、Oracle 資料庫與寄信伺服器），沒有設定對應的環境變數時自動略過。` : ''}`,
  });
  await s.finish();
});
