import { expect, test } from '@playwright/test';
import { MANUAL, fillStep, openCompute, selectStep } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-5（C-01-6 替代判準：節點納管設定儲存後重新載入一致率 100%）：「節點」分頁「節點納管設定」maies「編輯」→
// 用途、所屬池、備註 →「儲存」→ 重新載入頁面 → 列表與再次「編輯」的表單都和儲存值一致，共 3 次；第 3 次設回實際值（GPU 運算、gpu-shared）。
// 原值：用途未設定、所屬池未設定、備註空白（本平台版本新增的設定，部署後尚未設定過）。
const NODE = 'maies';
const ROUNDS = [
  { purpose: 'GPU 運算', pool: 'gpu-shared', poolLabel: 'gpu-shared（GPU 共享）', note: 'ZZ素材_納管測試第1次：平台主機' },
  { purpose: 'CPU 資料處理', pool: 'cpu-data', poolLabel: 'cpu-data（資料清洗）', note: 'ZZ素材_納管測試第2次：改成資料處理' },
  { purpose: 'GPU 運算', pool: 'gpu-shared', poolLabel: 'gpu-shared（GPU 共享）', note: '平台主機 MAIES（192.168.1.97），GPU 1 張' },
];

test('P09-05 節點清單與節點納管設定', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P09-05', title: '節點清單與節點納管設定（儲存後重新載入一致）', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['先在「節點納管設定」記下 maies 目前的用途、所屬池與備註；本節最後一次會設回實際值（GPU 運算、gpu-shared）。', '「新增伺服器的步驟」給資訊人員：節點加入工具在平台原始碼 `platform/deploy/k8s/add-node-k3s.sh`。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '新加入叢集的伺服器自動出現在「節點」分頁的「叢集節點」清單（新增伺服器的步驟見下方）。「節點納管設定」記錄每台伺服器在平台上的用途、所屬池與備註，存在平台資料庫，不改節點標籤；在「節點」分頁中位於「叢集節點」表下方、「工作負載路由檢查」上方。依契約附件冊 C-01 第 6 項「甲方未提供第二節點者，以節點納管設定儲存後重新載入一致率 100% 為準」，以下在現有伺服器 maies 上儲存、重新載入並核對 3 次，第 3 次設為實際值。');
  await openCompute(s, '節點');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  await s.step('「叢集節點」列出叢集中的伺服器', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    detail: '右上方註明「節點清單直接讀取叢集，不需另外設定」。',
  });
  const list = p.getByRole('table', { name: '節點納管設定列表' });
  const row = list.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: NODE, exact: true }) });
  await expect(row).toBeVisible();
  console.log(`[P09-05] 原值：${(await row.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('「節點納管設定」列出每台伺服器的用途、所屬池與備註', list, undefined, { zoom: false, detail: `目前內容：${(await row.innerText()).replace(/\s+/g, ' ').replace(/ 編輯$/, '')}。` });
  const results: string[] = [];
  for (const [i, r] of ROUNDS.entries()) {
    const n = i + 1;
    await s.step(`第 ${n} 次：在「${NODE}」按「編輯」`, row.getByRole('button', { name: `編輯節點 ${NODE} 的納管設定` }), 'click');
    const form = p.getByRole('form', { name: `節點納管設定「${NODE}」` });
    await expect(form).toBeVisible();
    await selectStep(s, `「用途」選「${r.purpose}」`, form.getByLabel('用途'), { label: r.purpose });
    await selectStep(s, `「所屬池」選「${r.poolLabel}」`, form.getByLabel('所屬池'), r.pool, n === 2 ? { detail: '欄位下方提示「與節點標籤不同：要真的改排程，請由系統管理者調整節點標籤（add-node-k3s.sh）」；納管設定只是平台的紀錄，不會改變實際排程。' } : undefined);
    await fillStep(s, '「備註」輸入說明', form.getByLabel('備註'), r.note, { detail: `輸入「${r.note}」。` });
    await s.step('按「儲存」', form.getByRole('button', { name: '儲存', exact: true }), 'click');
    const ok = p.getByText(`已儲存節點「${NODE}」的納管設定`);
    await expect(ok).toBeVisible();
    await s.step('出現「已儲存節點「maies」的納管設定」', ok);
    await s.wait('重新載入頁面（瀏覽器重新整理）', async () => {
      await p.reload();
      await p.waitForLoadState('networkidle').catch(() => undefined);
      await expect(row).toContainText(r.note, { timeout: 20_000 });
    }, { manual: false });
    const txt = (await row.innerText()).replace(/\s+/g, ' ');
    const listOk = txt.includes(r.purpose) && txt.includes(r.pool) && txt.includes(r.note);
    await row.scrollIntoViewIfNeeded();
    await s.step('重新載入後，列表的用途、所屬池、備註與儲存值相同', row, undefined, { detail: `列內容：${txt.replace(/ 編輯$/, '')}。` });
    await s.step('再按「編輯」', row.getByRole('button', { name: `編輯節點 ${NODE} 的納管設定` }), 'click');
    await expect(form).toBeVisible();
    const fv = {
      purpose: (await form.getByLabel('用途').locator('option:checked').innerText()).trim(),
      pool: await form.getByLabel('所屬池').inputValue(),
      note: await form.getByLabel('備註').inputValue(),
    };
    const formOk = fv.purpose === r.purpose && fv.pool === r.pool && fv.note === r.note;
    await s.step('表單帶出的值也和儲存值相同', form, undefined, { zoom: false, detail: `表單：用途「${fv.purpose}」、所屬池「${fv.pool}」、備註「${fv.note}」。` });
    await s.step('按「取消」', form.getByRole('button', { name: '取消', exact: true }), 'click');
    results.push(`第 ${n} 次：儲存「${r.purpose}／${r.pool}／${r.note}」→ 重新載入後列表${listOk ? '一致' : '不一致'}、編輯表單${formOk ? '一致' : '不一致'}`);
    console.log(`[P09-05] ${results.at(-1)}`);
    expect(listOk && formOk).toBe(true);
  }
  s.section('核對結果', `${results.map((x) => `- ${x}`).join('\n')}\n\n3 次儲存、重新載入後都一致（一致率 100%）。最後一次設為實際值：用途 GPU 運算、所屬池 gpu-shared。`);
  await s.finish();
});
