// 建模端使用性（2026-10-03 B 組與使用性測試回饋）：從資料集建立訓練任務、超參數說明與進階收合、K 折、
// 步驟條、排序與展開、指標白話與圖表、報表、失敗訊息、設定同步、部署此模型、即時推論。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { trainingMock, trainingMockOptions } from '../../src/mocks/training';
import type { TrainingConfig, TrainingKind, TrainingRun } from '../../src/pages/training/api';
import { splitFailure, warnings } from '../../src/pages/training/metrics';
import { planApplyDataset, suggestKind } from '../../src/pages/training/settingForm';
import { STATUS_TEXT, stepsOf } from '../../src/pages/training/RunSteps';
import { submittedNotice } from '../../src/pages/training/TrainingPage';
import { dataVersionText } from '../../src/pages/models/keyMetrics';
import { createApiClient } from '../../src/api/client';
import { renderApp } from '../render';

/** 直接以 API 存資料集的 Target／Feature（不依賴資料集頁的版面，那一頁由 A 組改版）。 */
async function saveTargetFeature(target: string, features: string[], steps: unknown[] = []) {
  const api = createApiClient({ base: 'http://localhost', getToken: async () => 'test-token:pi01', onUnauthorized: () => {} });
  await api.put('/api/projects/1/tabular/datasets/2/target-feature', { target, features, steps });
}

trainingMockOptions.stepMs = 0;
// 整套平行執行時頁面載入較慢
vi.setConfig({ testTimeout: 30_000 });

const saved: string[] = [];
beforeEach(() => {
  saved.length = 0;
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
});
afterEach(() => vi.restoreAllMocks());

function tabularConfig(kind: TrainingKind, extra: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    version: 1, kind, source: { type: 'tabular', dataset_id: 2 }, split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 1,
    tabular: { target: kind === 'tabular_regression' ? 'sbp' : 'diagnosis', features: ['age', 'bmi'], steps: [], algorithm: 'random_forest' },
    hyperparameters: {}, ...extra,
  };
}

function seed(name: string, config: TrainingConfig, owner = 'pi01') {
  const s = trainingMock();
  s.settings.push({ id: s.nextSetting++, project_id: 1, name, kind: config.kind, config, created_by: owner, updated_by: owner,
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' });
}

async function finish(user: UserEvent, name: string) {
  await user.click(await screen.findByRole('button', { name: `送出訓練「${name}」` }));
  await user.click(await screen.findByRole('button', { name: '重新整理' }));
  await user.click(screen.getByRole('button', { name: '重新整理' }));
  await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('已完成'));
}

describe('B1 從資料集建立訓練任務', () => {
  it('the dataset page links to a prefilled training form with the kind chosen from the target', async () => {
    await saveTargetFeature('diagnosis', ['age', 'sex', 'smoker']);   // 數字編碼的 0／1 → 分類
    const first = await renderApp('/data/tabular/2', 'pi01');
    const link = await screen.findByRole('link', { name: '用這份資料建立訓練任務' }, { timeout: 10_000 });
    expect(link).toHaveAttribute('href', '/training/new?tabular=2');
    await first.user.click(link);

    // 建立訓練任務精靈直接到「確認資料」，訓練種類依 Target 預選為分類
    expect(await screen.findByText(/已帶入資料集「lung-clinical」的設定：Target 欄位 diagnosis；Feature 欄位 3 個欄位/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '確認資料：結構式資料分類' })).toBeInTheDocument();
    await first.user.click(screen.getByRole('button', { name: '下一步：確認並送出' }));
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await first.user.click(within(form).getByRole('button', { name: '確認設定' }));
    expect(screen.getByLabelText('設定名稱')).toHaveValue('lung-clinical 訓練');
    await waitFor(() => expect(within(form).getByLabelText('Target 欄位')).toHaveValue('diagnosis'));
    const features = within(form).getByRole('group', { name: 'Feature 欄位' });
    expect(within(features).getByRole('checkbox', { name: 'sex' })).toBeChecked();
    expect(within(form).getByTestId('text-features')).toHaveTextContent('「sex、smoker」是文字或類別欄位，訓練時會自動轉成 0／1 欄位');
    await first.user.click(screen.getByRole('button', { name: '開始訓練' }));
    await screen.findByText(/訓練 #\d+（lung-clinical 訓練）/);
    expect(trainingMock().settings[0].config).toMatchObject({ kind: 'tabular_classification', source: { dataset_id: 2 },
      tabular: { target: 'diagnosis', features: ['age', 'sex', 'smoker'] } });
  });

  it('users without Training do not see the link', async () => {
    await renderApp('/data/tabular/2', 'md01');
    await screen.findByRole('heading', { name: /資料集：/ }, { timeout: 10_000 });
    expect(screen.queryByRole('link', { name: '用這份資料建立訓練任務' })).toBeNull();
  });

  it('numeric targets with many values suggest regression', () => {
    expect(suggestKind('numeric', 80)).toBe('tabular_regression');
    expect(suggestKind('numeric', 2)).toBe('tabular_classification');
    expect(suggestKind('categorical', null)).toBe('tabular_classification');
  });
});

describe('B2 超參數說明與 B3 K 折', () => {
  it('each hyperparameter has a plain explanation; rarely tuned ones are under advanced settings', async () => {
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '新增訓練設定' }));
    const form = await screen.findByRole('form', { name: '新增訓練設定' });
    expect(within(form).getByLabelText('訓練回合數')).toHaveAccessibleDescription(/看過幾遍.*預設 20/);
    // 骨幹網路是選項型參數：下拉選單，預設 DenseNet121（ImageNet 預訓練），說明預訓練是什麼
    const backbone = within(form).getByLabelText('骨幹網路') as HTMLSelectElement;
    expect(backbone.value).toBe('densenet121');
    expect(backbone).toHaveAccessibleDescription(/ImageNet.*微調.*預設 DenseNet121/);
    expect(within(backbone).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['densenet121', 'efficientnetb0', 'resnet50', 'simple']);
    const advanced = within(form).getByText('進階設定（一般不需要調整）').closest('details')!;
    expect(advanced.open).toBe(false);
    expect(within(advanced).getByLabelText('學習率')).toHaveAccessibleDescription(/修正模型的幅度/);
    expect(within(form).getByLabelText('隨機種子')).toHaveAccessibleDescription(/完全相同的結果/);
    await user.selectOptions(within(form).getByLabelText('訓練種類'), 'tabular_classification');
    await user.selectOptions(within(form).getByLabelText('演算法'), 'logistic_regression');
    expect(within(form).getByText('這個演算法使用建議值即可，不需要調整。')).toBeInTheDocument();
  });

  it('TC-B05-02 a K-fold setting is saved and read back identical; only the test share is asked', async () => {
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '新增訓練設定' }));
    const form = await screen.findByRole('form', { name: '新增訓練設定' });
    await user.type(within(form).getByLabelText('設定名稱'), 'kfold');
    await user.selectOptions(within(form).getByLabelText('訓練種類'), 'tabular_classification');
    await user.selectOptions(await within(form).findByLabelText('資料集'), await within(form).findByRole('option', { name: /^lung-clinical/ }));
    await waitFor(() => expect(within(form).getByLabelText('Target 欄位')).toBeEnabled());
    await user.selectOptions(within(form).getByLabelText('Target 欄位'), 'diagnosis');
    await user.click(within(within(form).getByRole('group', { name: 'Feature 欄位' })).getByRole('checkbox', { name: 'age' }));
    await user.click(within(form).getByRole('radio', { name: 'K 折交叉驗證' }));
    expect(within(form).queryByLabelText('訓練集（%）')).toBeNull();
    const folds = within(form).getByLabelText('交叉驗證折數（K）');
    await user.clear(folds);
    await user.type(folds, '4');
    await user.click(within(form).getByRole('button', { name: '儲存設定' }));
    await screen.findByText('已新增訓練設定「kfold」。');
    const config = trainingMock().settings[0].config;
    expect(config.validation).toEqual({ method: 'kfold', folds: 4 });
    expect(config.split).toEqual({ train: 0.8, validation: 0, test: 0.2 });

    await user.click(screen.getByRole('button', { name: '修改「kfold」' }));
    const edit = await screen.findByRole('form', { name: '修改訓練設定「kfold」' });
    expect(within(edit).getByRole('radio', { name: 'K 折交叉驗證' })).toBeChecked();
    expect(within(edit).getByLabelText('交叉驗證折數（K）')).toHaveValue(4);
    await user.click(within(edit).getByRole('button', { name: '儲存設定' }));
    await screen.findByText('已儲存訓練設定「kfold」的修改。');
    expect(trainingMock().settings[0].config).toEqual(config);
  });

  it('an old setting without validation opens as fixed split and still saves and runs', async () => {
    seed('old', tabularConfig('tabular_classification'));
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '修改「old」' }));
    const edit = await screen.findByRole('form', { name: '修改訓練設定「old」' });
    expect(within(edit).getByRole('radio', { name: '固定比例分群' })).toBeChecked();
    await user.click(within(edit).getByRole('button', { name: '儲存設定' }));
    await screen.findByText('已儲存訓練設定「old」的修改。');
    expect(trainingMock().settings[0].config.validation).toEqual({ method: 'holdout' });
    await finish(user, 'old');
  });
});

describe('B4 結果、B5 步驟條、B6 部署此模型', () => {
  it('step bar shows submitted → queued → training → done with icons and text', () => {
    expect(stepsOf('queued').map((s) => `${s.label}:${s.state}`)).toEqual(['已送出:done', '等待中:current', '訓練中:todo', '完成:todo']);
    expect(stepsOf('running').map((s) => s.state)).toEqual(['done', 'done', 'current', 'todo']);
    expect(stepsOf('failed').at(-1)).toEqual({ label: '失敗', state: 'failed' });
    // 送出後在背景準備資料（打包訓練影像）：第二步寫「準備資料中」
    expect(stepsOf('preparing').map((s) => `${s.label}:${s.state}`)).toEqual(['已送出:done', '準備資料中:current', '訓練中:todo', '完成:todo']);
  });

  it('a finished K-fold classification shows plain metrics, baseline, warnings, charts and a report', async () => {
    seed('cls', tabularConfig('tabular_classification', { split: { train: 0.8, validation: 0, test: 0.2 }, validation: { method: 'kfold', folds: 5 } }));
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '送出訓練「cls」' }));
    const steps = await screen.findByRole('list', { name: '訓練 #1 的進度' });
    expect(within(steps).getByText('等待中').closest('li')).toHaveAttribute('aria-current', 'step');
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('已完成'));

    const cards = screen.getByRole('list', { name: '訓練 #1 的重點指標' });
    expect(cards).toHaveTextContent(/準確率\d+(\.\d)?%80 人輪流當檢查資料，平均猜對 \d+%/);
    expect(cards).toHaveTextContent('AUC（ROC 曲線下面積）');
    expect(cards).toHaveTextContent('0.5 等於亂猜');
    expect(cards).toHaveTextContent(/敏感度\d+(\.\d)?%實際為「1」的人，模型抓到 \d+%/);
    expect(cards).toHaveTextContent('特異度');
    expect(screen.getByTestId('baseline')).toHaveTextContent(/比較基準：每個人都猜「0」（訓練集最常見的）可猜對 \d+%/);
    // 測試集的比較基準細節、提醒、K 折表在「詳細」裡
    const details = screen.getByTestId('result-details');
    expect(within(details).getByText(/比較基準：全部猜訓練集最常見的類別（測試集）：55%/).closest('p')).toHaveTextContent(
      '訓練集中最常見的是「0」（80 人中 48 人）；如果測試集每個人都猜「0」，20 人中會猜對 11 人');
    expect(within(details).getByText(/測試集只有 20 人/)).toHaveTextContent('上方的結論用 K 折平均');
    expect(screen.getByRole('table', { name: '訓練 #1 的 K 折結果' })).toHaveTextContent(/準確率\d+(\.\d)?% ± \d/);
    expect(await screen.findByRole('table', { name: '訓練 #1 的混淆矩陣' })).toHaveTextContent('6 人（75%），正確');
    expect(screen.getByText(/ROC 曲線（測試集，陽性＝「1」）/)).toBeInTheDocument();
    expect(screen.getByText('特徵重要性（打亂後分數下降多少）')).toBeInTheDocument();
    const shap = screen.getByTestId('shap-chart');
    expect(within(shap).getByRole('figure', { name: 'SHAP：每位病人的影響' })).toBeInTheDocument();
    expect(shap).toHaveTextContent(/單位是 [A-Za-z].*＝1 的預測機率。平均影響最大的是/);
    // 說明的配色與圖例一致：藍＝偏低、橘＝偏高
    expect(shap).toHaveTextContent('越偏橘代表這個特徵的值越高、越偏藍越低');
    expect(shap).not.toHaveTextContent('越紅');
    expect(screen.getByTestId('learning-curve-reading')).toHaveTextContent('再增加資料可能讓模型更好');
    await user.click(screen.getByRole('button', { name: '下載報表（可列印）' }));
    await screen.findByText('已下載 training-run-1-report.html');
    expect(saved).toEqual(['training-run-1-report.html']);

    const deploy = screen.getByRole('link', { name: '部署並設定權限' });
    expect(deploy.getAttribute('href')).toBe('/models/1/share');
    await user.click(screen.getByRole('link', { name: '訓練紀錄' }));
    expect(await screen.findByRole('table', { name: '訓練清單' })).toHaveTextContent(/（AUC 0\.\d\d，5 折平均）/);
  });

  it('regression shows R², RMSE against the predict-the-mean baseline and the scatter and residual charts', async () => {
    seed('reg', tabularConfig('tabular_regression'));
    const { user } = await renderApp('/training/settings', 'pi01');
    await finish(user, 'reg');
    expect(screen.getByRole('list', { name: '訓練 #1 的重點指標' })).toHaveTextContent('R²（解釋量）');
    expect(screen.getByTestId('baseline')).toHaveTextContent('比較基準：每次都猜平均值，RMSE 是 16.2；模型的 RMSE 要明顯低於它才有用。');
    expect(await screen.findByText('預測值與實際值')).toBeInTheDocument();
    expect(screen.getByText('殘差分布（實際值 − 預測值）')).toBeInTheDocument();
  });

  it('the run list shows everyone, newest first, and filters by creator and status', async () => {
    seed('a', tabularConfig('tabular_classification'));
    seed('b', tabularConfig('tabular_classification'));
    const { user } = await renderApp('/training/settings', 'pi01');
    await finish(user, 'a');
    await user.click(screen.getByRole('link', { name: '訓練設定' }));
    await finish(user, 'b');
    const run = (id: number) => trainingMock().runs.find((r) => r.id === id)!;
    trainingMock().runs.push({ ...run(1), id: 99, name: '別人的訓練', created_by: 'ra01' });
    await user.click(screen.getByRole('link', { name: '訓練紀錄' }));
    const order = () => within(screen.getByRole('table', { name: '訓練清單' })).getAllByRole('link', { name: /^查看(結果|進度) #/ }).map((b) => b.textContent);
    await waitFor(() => expect(order()).toEqual(['查看結果 #99', '查看結果 #2', '查看結果 #1']));
    await user.type(screen.getByLabelText('建立者'), 'ra01');
    await waitFor(() => expect(order()).toEqual(['查看結果 #99']));
    await user.click(screen.getByRole('button', { name: '清除篩選' }));
    await user.selectOptions(screen.getByLabelText('狀態'), 'failed');
    expect(await screen.findByText('沒有符合篩選條件的訓練。')).toBeInTheDocument();
  });

  it('a failure shows the Chinese reason, a fix link and collapsed technical details', async () => {
    seed('會失敗', tabularConfig('tabular_classification'));
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '送出訓練「會失敗」' }));
    await user.click(await screen.findByRole('button', { name: '重新整理' }));
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('失敗'));
    expect(screen.getByRole('link', { name: '前往修正：資料集的資料清洗' })).toHaveAttribute('href', '/data/tabular/2/prepare');
  });
});

describe('設定與資料集同步、執行方式、部署捷徑、即時推論', () => {
  it('a setting whose dataset Target/Feature changed offers to apply the new ones', async () => {
    seed('舊的', tabularConfig('tabular_classification', { tabular: { target: 'diagnosis', features: ['age', 'smoker_current'], steps: [], algorithm: 'random_forest' } }));
    await saveTargetFeature('diagnosis', ['age', 'smoker']);
    const { user } = await renderApp('/training/settings', 'pi01');
    // 列上標示「資料集設定已變更」；差異說明與套用按鈕在詳情面板
    expect(await screen.findByText('資料集設定已變更')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: '查看「舊的」的詳細設定' }));
    expect(await screen.findByText('與資料集設定不同')).toBeInTheDocument();
    expect(screen.getByTestId('setting-difference')).toHaveTextContent('與資料集目前的設定不同：Feature 多了 smoker_current，少了 smoker。');
    await user.click(screen.getByRole('button', { name: '套用資料集設定到「舊的」' }));
    await screen.findByText('已把資料集目前的欄位與前處理套用到「舊的」。');
    expect(trainingMock().settings[0].config.tabular!.features).toEqual(['age', 'smoker']);
    await waitFor(() => expect(screen.queryByText('與資料集設定不同')).toBeNull());
  });

  it('六-8 a regression setting warns before taking a classification Target from the dataset and can keep its own Target', async () => {
    seed('血壓迴歸', tabularConfig('tabular_regression', { tabular: { target: 'sbp', features: ['age', 'bmi'], steps: [], algorithm: 'random_forest' } }));
    await saveTargetFeature('diagnosis', ['age', 'bmi', 'sbp', 'dbp']);
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '查看「血壓迴歸」的詳細設定' }));
    await user.click(await screen.findByRole('button', { name: '套用資料集設定到「血壓迴歸」' }));
    const dialog = await screen.findByRole('dialog', { name: '任務類型不符' });
    expect(dialog).toHaveTextContent('資料集的 Target「diagnosis」是數值欄位（2 種不同的值），適合「結構式分類」；這份設定是「結構式迴歸」。');
    expect(dialog).toHaveTextContent('Target 欄位：「sbp」改成「diagnosis」');
    expect(dialog).toHaveTextContent('Feature 欄位：加入 sbp、dbp');
    // 取消：什麼都不改
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trainingMock().settings[0].config.tabular!.target).toBe('sbp');
    // 保留 Target：其他照資料集，Target 不會同時出現在 Feature
    const before = trainingMock().settings[0].updated_at;
    await user.click(await screen.findByRole('button', { name: '查看「血壓迴歸」的詳細設定' }));
    await user.click(screen.getByRole('button', { name: '套用資料集設定到「血壓迴歸」' }));
    const keep = within(await screen.findByRole('dialog')).getByRole('button', { name: '保留 Target「sbp」，套用其他設定' });
    // 建議的做法不是危險操作：主要色，不是紅色
    expect(keep).toHaveClass('btn--primary');
    expect(keep).not.toHaveClass('btn--danger');
    await user.click(keep);
    await screen.findByText('已把資料集的 Feature 與前處理套用到「血壓迴歸」，Target 維持「sbp」。');
    expect(trainingMock().settings[0].config.tabular!.target).toBe('sbp');
    expect(trainingMock().settings[0].config.tabular!.features).toEqual(['age', 'bmi', 'dbp']);
    expect(trainingMock().settings[0].config.tabular!.keep_target).toBe('diagnosis');
    expect(trainingMock().settings[0].kind).toBe('tabular_regression');
    expect(trainingMock().settings[0].updated_at).not.toBe(before);
    // 已選擇保留 Target：提示與列上的「資料集設定已變更」都消失
    await waitFor(() => expect(screen.queryByText('與資料集設定不同')).toBeNull());
    expect(screen.queryByText('資料集設定已變更')).toBeNull();
  });

  it('六-8 a classification setting can still take a many-valued numeric Target after confirming', async () => {
    seed('分類', tabularConfig('tabular_classification'));
    await saveTargetFeature('sbp', ['age', 'bmi']);
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '查看「分類」的詳細設定' }));
    await user.click(await screen.findByRole('button', { name: '套用資料集設定到「分類」' }));
    const dialog = await screen.findByRole('dialog', { name: '任務類型不符' });
    expect(dialog).toHaveTextContent('適合「結構式迴歸」；這份設定是「結構式分類」');
    await user.click(within(dialog).getByRole('button', { name: '仍要全部套用（Target 也換）' }));
    await screen.findByText('已把資料集目前的欄位與前處理套用到「分類」。');
    expect(trainingMock().settings[0].config.tabular!.target).toBe('sbp');
  });

  it('六-8 planApplyDataset: same type applies directly; a non-numeric Target never replaces a regression Target', () => {
    const tab = { target: 'sbp', features: ['age', 'bmi'], steps: [], algorithm: 'random_forest' };
    const cols = [{ name: 'sbp', kind: 'numeric', unique: 80 }, { name: 'dbp', kind: 'numeric', unique: 50 }, { name: 'diagnosis', kind: 'boolean', unique: 2 }];
    expect(planApplyDataset('tabular_regression', tab, { target: 'dbp', features: ['age'], steps: [] }, cols).mismatch).toBeNull();
    expect(planApplyDataset('tabular_regression', tab, { target: 'sbp', features: ['age', 'glucose'], steps: [] }, []).mismatch).toBeNull();
    const plan = planApplyDataset('tabular_regression', tab, { target: 'diagnosis', features: ['age', 'sbp'], steps: [], missing: 'impute' }, cols);
    expect(plan.mismatch).toBe('資料集的 Target「diagnosis」是是否欄位，適合「結構式分類」；這份設定是「結構式迴歸」。');
    expect(plan.fullAllowed).toBe(false);
    expect(plan.keepTarget).toMatchObject({ target: 'sbp', features: ['age'], missing: 'impute' });
    expect(plan.keepChanges).toEqual(['Feature 欄位：移除 bmi', '缺值處理：「不使用有缺值的病人」改成「補值」']);
    // 原 Target 在資料集前處理後不存在：不能只保留 Target
    expect(planApplyDataset('tabular_regression', tab, { target: 'diagnosis', features: ['age'], steps: [] }, cols.slice(2)).keepTarget).toBeNull();
  });

  it('only administrators see the fake-trainer option; settings default to mine', async () => {
    seed('mine', tabularConfig('tabular_classification'));
    seed('theirs', tabularConfig('tabular_classification'), 'ra01');
    await renderApp('/training/settings', 'pi01');
    expect(await screen.findByRole('button', { name: '送出訓練「mine」' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '送出訓練「theirs」' })).toBeNull();
    expect(screen.getByText('（另有 1 份其他人的設定）')).toBeInTheDocument();
    expect(screen.queryByLabelText('執行方式')).toBeNull();
  });

  it('share shortcut opens that model and suggests a name; try-out prediction shows the probability of diagnosis＝1', async () => {
    seed('心臟科確診預測', tabularConfig('tabular_classification', { tabular: { target: 'diagnosis', features: ['age', 'sex'], steps: [], algorithm: 'random_forest' } }));
    const { user } = await renderApp('/training/settings', 'pi01');
    await finish(user, '心臟科確診預測');
    await user.click(screen.getByRole('link', { name: '部署並設定權限' }));
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await waitFor(() => expect(within(form).getByLabelText('顯示名稱（同事看到的名稱，可用中文）')).toHaveValue('心臟科確診預測'));

    // 推論分頁：模型已選好，填一位病人
    await user.click(screen.getByRole('link', { name: '推論' }));
    const tryForm = await screen.findByRole('form', { name: '一位病人' });
    expect(within(tryForm).queryByLabelText('模型')).toBeNull();
    await user.click(within(tryForm).getByRole('button', { name: '預測' }));
    expect(await within(tryForm).findByRole('alert')).toHaveTextContent('請填寫：age、sex');
    await user.type(within(tryForm).getByLabelText('age'), '61');
    await user.selectOptions(within(tryForm).getByLabelText('sex'), 'M');
    await user.click(within(tryForm).getByRole('button', { name: '預測' }));
    expect(await within(tryForm).findByTestId('try-result')).toHaveTextContent(/^diagnosis＝1 的機率 \d+%（模型預測為「[01]」）。$/);
  });
});

describe('metric helpers', () => {
  const run = (metrics: Record<string, unknown>, kind: TrainingKind = 'tabular_classification') => ({ kind, metrics, executor: 'template' }) as TrainingRun;

  it('old failure messages with a Python stack keep only the reason on top', () => {
    const old = '訓練程式以 1 結束： File "/work/template/runtime.py", line 131, in main ^^^ tabular.errors.TabularError: Feature 欄位「sex、smoker」不是數值，請先做類別編碼（例如 One Hot Encoding）';
    expect(splitFailure(old)).toEqual({ reason: 'Feature 欄位「sex、smoker」不是數值，請先做類別編碼（例如 One Hot Encoding）', details: old });
    expect(splitFailure('原因\n---\n細節')).toEqual({ reason: '原因', details: '細節' });
    expect(splitFailure('由 pi01 取消')).toEqual({ reason: '由 pi01 取消', details: '' });
  });

  it('warns about validation/test gaps, memorising the training data and no gain over the baseline', () => {
    const notes = warnings(run({ rows: { train: 300, validation: 100, test: 100 }, train: { accuracy: 0.95 }, validation: { accuracy: 0.8 },
      test: { accuracy: 0.62, baseline_accuracy: 0.6 } }));
    expect(notes.join('\n')).toMatch(/驗證集與測試集的準確率差很多（80% 對 62%）/);
    expect(notes.join('\n')).toMatch(/模型可能只記住了訓練集/);
    expect(notes.join('\n')).toMatch(/沒有明顯高於「全部都猜最常見類別」/);
    expect(notes.join('\n')).not.toMatch(/測試集只有/);
  });
});

describe('準備資料中（背景打包訓練影像）', () => {
  it('a preparing run has its own wording in the notice, the step bar and the data version', () => {
    expect(STATUS_TEXT.preparing).toContain('準備資料中');
    const notice = submittedNotice(7, '胸片', 'preparing');
    expect(notice.tone).toBe('info');
    expect(notice.text).toContain('正在準備資料');
    expect(dataVersionText({ dataset_version_id: null, label_dataset: null })).toContain('準備資料中');
    expect(dataVersionText({ dataset_version_id: 5, label_dataset: null })).toBe('#5');
  });
});
