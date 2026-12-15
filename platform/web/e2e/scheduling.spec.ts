import { expect as baseExpect, loginAs, test } from './fixtures';

// 這台開發機由多個工作共用，負載高時 dev server 首次編譯頁面較慢：等待上限放寬到 15 秒
const expect = baseExpect.configure({ timeout: 15_000 });

test.describe('GPU 容量與區塊（原共享排程設定）', () => {
  test('TC-A02-07 修改設定 3 次，每次重新載入後一致', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/scheduling');
    await expect(page.getByRole('heading', { level: 1, name: 'GPU 容量與區塊' })).toBeVisible();
    // 驗收模式：1 張實體卡切 3 個區塊（獨佔 ×2＋共享）；實體卡不會被算成 3 張
    await expect(page.getByRole('table', { name: '實體卡' }).getByRole('row')).toHaveCount(2);
    await expect(page.getByRole('table', { name: '區塊' }).getByRole('row')).toHaveCount(4);
    await expect(page.getByText(/不是硬體隔離，運算會互相影響/)).toBeVisible();
    await expect(page.getByTestId('current-concurrent')).toHaveText('4 件');
    const changes = [
      ['2', '30'],
      ['8', '120'],
      ['16', '1440'],
    ];
    let consistent = 0;
    for (const [concurrent, timeout] of changes) {
      await page.getByRole('button', { name: '編輯設定' }).click();
      const panel = page.getByRole('dialog', { name: '編輯 GPU 容量設定' });
      await panel.getByLabel(/^共享池同時執行數上限/).fill(concurrent);
      await panel.getByLabel(/^工作執行時限/).fill(timeout);
      await page.getByRole('button', { name: '儲存設定' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'GPU 容量設定已儲存' })).toBeVisible();
      await expect(panel).toBeHidden();

      await page.reload();
      await expect(page.getByTestId('current-concurrent')).toHaveText(`${concurrent} 件`);
      await expect(page.getByTestId('current-timeout')).toHaveText(`${timeout} 分鐘`);
      consistent++;
    }
    expect(consistent).toBe(3);
  });

  test('輸入時即時試算；區塊超過任務空間時顯示錯誤，不能儲存', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/compute/capacity');
    await page.getByRole('button', { name: '編輯設定' }).click();
    const panel = page.getByRole('dialog', { name: '編輯 GPU 容量設定' });
    // 區塊 1 改成 30 GB：任務上限跟著變
    await panel.getByLabel('區塊 1 大小（GB，留空＝其餘全部）').fill('30');
    await expect(panel.getByTestId('preview-limit-b1')).toHaveText('30.0 GB');
    // 區塊 1 改成 100 GB：超過這張卡的任務空間
    await panel.getByLabel('區塊 1 大小（GB，留空＝其餘全部）').fill('100');
    await expect(panel.getByRole('alert')).toContainText('超過這張卡的任務空間');
    await page.getByRole('button', { name: '儲存設定' }).click();
    await expect(panel.getByRole('alert').last()).toContainText('超過這張卡的任務空間');
    // 未儲存就關閉：先確認
    await panel.getByRole('button', { name: '取消' }).click();
    await page.getByRole('button', { name: '不儲存，關閉' }).click();
    await page.reload();
    await expect(page.getByRole('table', { name: '區塊' })).toContainText('24.0 GB');
  });

  test('TC-A03-03 非 Admin 直接輸入網址被擋', async ({ page }) => {
    await loginAs(page, 'pi01');
    for (const path of ['/admin/scheduling', '/admin/scheduling/groups', '/admin/scheduling/gpu-dashboard']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: '無法存取此功能' })).toBeVisible();
    }
  });
});

test.describe('GPU 群組與叢集', () => {
  test('TC-C01-02 建立 2 個群組，重新載入後一致', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/scheduling/groups');
    const form = page.getByRole('form', { name: '新增 GPU 群組' });
    for (const [name, pool, count] of [
      ['team-a', 'gpu-exclusive', '2'],
      ['team-b', 'gpu-shared', '1'],
    ]) {
      // 新增表單在右側滑出面板；新增成功後面板關閉、右上浮動提示
      await page.getByRole('button', { name: '新增 GPU 群組 ＋' }).click();
      await form.getByLabel(/^群組名稱/).fill(name);
      await form.getByLabel('GPU 池').selectOption(pool);
      await form.getByLabel('GPU 數量').fill(count);
      await form.getByRole('button', { name: '新增群組' }).click();
      await expect(page.getByText(`已新增 GPU 群組「${name}」`)).toBeVisible();
    }
    await page.reload();
    const table = page.getByRole('table', { name: 'GPU 群組列表' });
    await expect(table.getByRole('row', { name: /^team-a/ })).toContainText('獨占');
    await expect(table.getByRole('row', { name: /^team-b/ })).toContainText('共享（時間片）');
    await expect(table.getByRole('row')).toHaveCount(5);
  });

  test('TC-C01-01 節點清單列出所有節點與 GPU 數', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/scheduling/nodes');
    const table = page.getByRole('table', { name: '叢集節點列表' });
    await expect(table.getByRole('row')).toHaveCount(6);
    await expect(table.getByRole('row', { name: /^ai-platform-worker3/ })).toContainText('gpu-exclusive');
    // 有 GPU 容量設定（模擬：驗收模式 1 張卡切 3 塊）：摘要用實體卡＋區塊的說法，區塊不算成卡
    await expect(page.getByRole('list', { name: '叢集摘要' })).toContainText('實體 GPU1');
    await expect(page.getByRole('list', { name: '叢集摘要' })).toContainText('GPU 區塊3 個（獨佔 2、共享 1）');
  });
});

test.describe('專案工作', () => {
  test('TC-A02-05 送出訓練工作：排隊→執行→完成；Dashboard 在執行期間顯示該工作', async ({ page, context }) => {
    test.setTimeout(60_000); // 模擬工作真的要跑幾秒
    await loginAs(page, 'admin01');
    await page.goto('/training');
    await page.getByRole('link', { name: /專案工作/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: '專案工作' })).toBeVisible();

    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByLabel(/^執行秒數/).fill('6');
    await form.getByRole('button', { name: '送出工作' }).click();
    await expect(page.getByText('已送出工作 1，進入佇列 gpu-exclusive')).toBeVisible();
    const row = page.getByRole('table', { name: '工作列表' }).getByRole('row', { name: /^1 / });
    await expect(row).toContainText('執行中');

    // TC-C01-04：同一個瀏覽器分頁的模擬狀態；Dashboard 的 Project ID、Training ID、使用者與工作一致
    await page.goto('/admin/scheduling/gpu-dashboard');
    const running = page.getByRole('table', { name: '執行中的 GPU 工作' }).getByRole('row').nth(1);
    await expect(running).toContainText('ai-platform-worker3');
    await expect(running.getByRole('cell')).toHaveText(['ai-platform-worker3', '0', '0', 'P1-lung-ct', '1', '1', '1', 'admin01', /^job-1-/]);

    await page.goto('/training/jobs');
    await expect(page.getByRole('table', { name: '工作列表' }).getByRole('row', { name: /^1 / })).toContainText('已完成', { timeout: 15_000 });
    await expect(page.getByText('沒有進行中的工作。')).toBeVisible();
    expect(context.pages()).toHaveLength(1);
  });

  test('TC-C01-08 取消等待中的工作後，下一件照順序執行', async ({ page }) => {
    test.setTimeout(60_000); // 模擬工作真的要跑幾秒
    await loginAs(page, 'pi01');
    await page.goto('/training/jobs');
    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByLabel(/^執行秒數/).fill('5');
    for (let i = 1; i <= 4; i++) {
      await form.getByRole('button', { name: '送出工作' }).click();
      await expect(page.getByText(`已送出工作 ${i}，進入佇列 gpu-exclusive`)).toBeVisible();
    }
    const table = page.getByRole('table', { name: '工作列表' });
    await expect(table.getByRole('row', { name: /^3 / })).toContainText('等待中');
    await expect(table.getByRole('row', { name: /^4 / })).toContainText('等待中');
    await table.getByRole('button', { name: '取消工作 3' }).click();
    await page.getByRole('dialog', { name: '取消工作' }).getByRole('button', { name: '確定取消工作' }).click();
    await expect(table.getByRole('row', { name: /^3 / })).toContainText('已取消');
    await expect(table.getByRole('row', { name: /^4 / })).toContainText('已完成', { timeout: 20_000 });
    await expect(table.getByRole('row', { name: /^1 / })).toContainText('已完成');
    await expect(table.getByRole('row', { name: /^2 / })).toContainText('已完成');
  });

  test('後台調整佇列順序、暫存後恢復排隊', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/training/jobs');
    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByLabel(/^執行秒數/).fill('600');
    for (let i = 1; i <= 4; i++) {
      await form.getByRole('button', { name: '送出工作' }).click();
      await expect(page.getByText(`已送出工作 ${i}，進入佇列 gpu-exclusive`)).toBeVisible();
    }
    await page.goto('/admin/scheduling/queues');
    const table = page.getByRole('table', { name: '佇列 gpu-exclusive' });
    await expect(table.getByRole('row', { name: /^第 1 位 3 / })).toBeVisible();
    await table.getByRole('button', { name: '下移工作 3' }).click();
    await page.getByRole('button', { name: '套用 gpu-exclusive 的順序' }).click();
    await expect(page.getByText('已套用 gpu-exclusive 的順序：4、3')).toBeVisible();
    await expect(table.getByRole('row', { name: /^第 1 位 4 / })).toBeVisible();
    await table.getByRole('button', { name: '暫存工作 4' }).click();
    await expect(table.getByRole('row', { name: /^暫存（admin01/ })).toContainText('已暫存');
    await table.getByRole('button', { name: '恢復排隊工作 4' }).click();
    await expect(table.getByRole('row', { name: /^第 2 位 4 / })).toBeVisible();
  });

  test('TC-A03-05 沒有 Training 權限的帳號直接輸入網址被擋', async ({ page }) => {
    await loginAs(page, 'vw01');
    await page.goto('/training/jobs');
    await expect(page.getByRole('heading', { name: '無法存取此功能' })).toBeVisible();
    await expect(page.getByText(/沒有 Training 權限/)).toBeVisible();
  });
});

test.describe('監控儀表板', () => {
  test('入口頁連到 Grafana、Prometheus、Alertmanager、Mailpit', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/scheduling/monitoring');
    const links = page.getByRole('list', { name: '監控工具' }).getByRole('link');
    await expect(links).toHaveCount(4);
    await expect(links.first()).toHaveAttribute('href', /^http:\/\/127\.0\.0\.1:33000$/);
    await expect(links.first()).toHaveAttribute('target', '_blank');
  });
});

test.describe('磚與卡片對齊', () => {
  // `.section > * + *` 曾讓格線裡第 2 個起的磚往下掉約 16px（TC-C01-01、TC-C01-04 的截圖）
  async function tops(list: import('@playwright/test').Locator) {
    await expect(list.getByRole('listitem').first()).toBeVisible();
    const boxes = await list.locator(':scope > li').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    return boxes;
  }

  test('TC-C01-01 叢集節點的摘要磚同一列頂端對齊', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/scheduling/nodes');
    const t = await tops(page.getByRole('list', { name: '叢集摘要' }));
    expect(t.length).toBeGreaterThan(1);
    expect(new Set(t).size, `頂端：${t.join(', ')}`).toBe(1);
  });

  test('TC-C01-04 GPU Dashboard 的卡片同一列頂端對齊', async ({ page }) => {
    await loginAs(page, 'admin01');
    // 區塊模式下每張實體卡一張卡片：模擬換成正式三卡（GPU 0 共享、GPU 1、2 獨佔），才有同一列的 3 張卡片
    await page.goto('/admin/compute/gpu');
    await baseExpect(page.getByLabel('GPU 實體卡與區塊')).toContainText('實體卡 1 張');
    await page.evaluate(async () => {
      const cards = [0, 1, 2].map((index) => ({ index, uuid: `GPU-mock-${index}`, total_mib: 97887, node: index === 0 ? 'ai-platform-worker4' : 'ai-platform-worker3' }));
      const res = await fetch('/api/__mock/gpu-cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cards }) });
      if (!res.ok) throw new Error(`gpu-cards ${res.status}`);
    });
    await page.goto('/admin/scheduling/gpu-dashboard');
    await baseExpect(page.getByLabel('GPU 實體卡與區塊')).toContainText('實體卡 3 張・區塊 3 個');
    const t = await tops(page.getByRole('list', { name: 'GPU Dashboard' }));
    expect(t.length).toBe(3);
    expect(new Set(t).size, `頂端：${t.join(', ')}`).toBe(1);
  });

  test('Admin Dashboard 的總覽磚同一列頂端對齊', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/dashboard');
    const t = await tops(page.getByRole('list', { name: 'Dashboard' }));
    expect(t.length).toBe(8);
    const firstRow = t.filter((y) => y === t[0]);
    expect(firstRow.length, `頂端：${t.join(', ')}`).toBeGreaterThan(1);
  });
});

// docs/specs/gpu-ticket-vram.md：號碼牌、VRAM 上限的拒絕說明、記憶體不足的建議值（模擬：驗收模式 1 張卡切 3 塊，獨佔 24 GB × 2）
test.describe('GPU 號碼牌與 VRAM', () => {
  test('超過獨佔區塊上限：送出被拒絕，顯示不允許什麼／為什麼／怎麼辦／技術代碼', async ({ page }) => {
    await loginAs(page, 'admin01');
    await page.goto('/admin/compute/jobs');
    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByText('進階設定：GPU 張數與 VRAM 需求').click();
    await expect(form.getByLabel('GPU 張數（區塊數）').locator('option')).toHaveCount(2);
    await form.getByText(/^VRAM 需求：/).click();
    await form.getByLabel(/^每張需要的 VRAM/).fill('30');
    await form.getByRole('button', { name: '送出工作' }).click();
    const r = page.getByTestId('capacity-rejection');
    await expect(r).toContainText('不允許送出：VRAM 需求超過獨佔區塊上限');
    await expect(r).toContainText('為什麼：');
    await expect(r).toContainText('怎麼辦：');
    await expect(r).toContainText('技術代碼：vram_exceeds_block');
  });

  test('記憶體不足失敗：顯示實際用量與建議值，可用建議值重新送出', async ({ page }) => {
    test.setTimeout(60_000);
    await loginAs(page, 'admin01');
    await page.goto('/admin/compute/jobs');
    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByLabel(/^執行秒數/).fill('2');
    await form.getByText('進階設定：GPU 張數與 VRAM 需求').click();
    await form.getByText(/^VRAM 需求：/).click();
    await form.getByLabel(/^每張需要的 VRAM/).fill('2');
    await form.getByRole('button', { name: '送出工作' }).click();
    await expect(page.getByText(/已送出工作 1，進入佇列 gpu-exclusive，號碼牌 #1/)).toBeVisible();
    const suggestion = page.getByTestId('vram-suggestion-1').first();
    await expect(suggestion).toContainText('實際用到 2.0 GB，建議改成 3.0 GB', { timeout: 20_000 });
    await suggestion.getByRole('button', { name: /用建議值 3.0 GB 重新送出工作 1/ }).click();
    await expect(page.getByText(/已用建議值 3.0 GB 重新送出：已送出工作 2/)).toBeVisible();
  });

  test('佇列頁顯示號碼牌、等待原因與池容量；調整順序後號碼牌不變', async ({ page }) => {
    test.setTimeout(60_000);
    await loginAs(page, 'admin01');
    await page.goto('/admin/compute/jobs');
    const form = page.getByRole('form', { name: '送出工作' });
    await form.getByLabel(/^執行秒數/).fill('60');
    for (let i = 1; i <= 4; i++) {
      await form.getByRole('button', { name: '送出工作' }).click();
      await expect(page.getByText(new RegExp(`已送出工作 ${i}，`))).toBeVisible();
    }
    await page.goto('/admin/compute/queues');
    const queue = page.getByRole('region', { name: /GPU 獨占池/ });
    await expect(queue.getByTestId('capacity-gpu-exclusive')).toContainText('上限 2 塊・使用中 2 塊・剩餘 0 塊');
    await expect(queue.getByTestId('wait-reason-3')).toContainText('需要 1 塊，目前空 0 塊');
    await expect(queue.getByTestId('wait-reason-4')).toContainText('前面還有 1 個號碼（#3）');
    await queue.getByRole('button', { name: '上移工作 4' }).click();
    await queue.getByRole('button', { name: '套用 gpu-exclusive 的順序' }).click();
    const first = queue.locator('tr.sch-job--waiting').first();
    await expect(first).toContainText('#4');
    await expect(first).toContainText('第 1 位');
  });
});
