// smoke G2／G4B 修正：顯示名稱、機率說法、「1.0」→「1」、curl 範例用原始欄位、小樣本 AUC、依欄位切分。
import { describe, expect, it } from 'vitest';
import { chancePhrase, classText, noteRest, positiveNote } from '../../src/pages/inference/positive';
import type { Model } from '../../src/pages/inference/api';
import { curlExample, exampleRow, pythonCallExample } from '../../src/pages/deployment/DeploymentPage';
import { resultText } from '../../src/pages/deployment/TryPredict';
import { featureText, grade, verdict } from '../../src/pages/training/metrics';
import { labelsFromForm, parsePairs, splitByText } from '../../src/pages/training/settingForm';
import type { TrainingRun } from '../../src/pages/training/api';

const LABELS = { target: '兩年內死亡', classes: { '1': '兩年內死亡', '0': '兩年後仍存活' }, columns: { tumor_nodul: '腫瘤數目' } };

const model = (card: Partial<Model['card']> = {}): Model => ({
  id: 1, name: 'm', kind: 'tabular_classification', format: 'pkl', sha256: '', filename: 'model.pkl', created_by: 'pi01', created_at: '',
  card: { target: 'death_within_24m', classes: ['0', '1'], features: ['age', 'tumor_nodul_multinodular', 'tumor_nodul_uninodular'],
    inputs: [{ name: 'age', type: 'number', min: 40, max: 85 }, { name: 'tumor_nodul', type: 'category', values: ['multinodular', 'uninodular'] }], ...card },
});

describe('機率的說法（G4B-03、G4B-04）', () => {
  it('沒設顯示名稱時與先前相同，舊模型的 1.0 寫成 1', () => {
    expect(chancePhrase('death_within_24m', '1')).toBe('death_within_24m＝1 的機率');
    expect(chancePhrase('death_within_24m', '1.0')).toBe('death_within_24m＝1 的機率');
    expect(classText('0.0')).toBe('0');
  });
  it('設了陽性類別的名稱時說「兩年內死亡機率」', () => {
    expect(chancePhrase('death_within_24m', '1', LABELS)).toBe('兩年內死亡機率');
    expect(classText('1', LABELS)).toBe('1（兩年內死亡）');
    expect(positiveNote('兩年內死亡機率 30%（age 缺值，已用訓練資料的中位數 61 補上）', 'death_within_24m', '1', 0.27, LABELS))
      .toBe('兩年內死亡機率 27%（age 缺值，已用訓練資料的中位數 61 補上）');
    expect(noteRest('兩年內死亡機率 27%')).toBe('');
    expect(noteRest('death_within_24m＝1 的機率 27%（x）')).toBe('x');
  });
  it('一位病人的結果句', () => {
    const text = resultText(model({ labels: LABELS }), { prediction: '0', probability: '0.73', positive: '0.27', note: '' });
    expect(text).toBe('兩年內死亡機率 27%（模型預測為「0（兩年後仍存活）」）。');
    expect(resultText(model(), { prediction: '0.0', probability: '0.73', note: '' })).toBe('death_within_24m＝1 的機率 27%（模型預測為「0」）。');
  });
});

describe('給資訊人員的呼叫範例（G4B-07）', () => {
  it('用原始欄位與能用的值，不用 One-Hot 欄名', () => {
    expect(exampleRow(model())).toEqual({ age: 40, tumor_nodul: 'multinodular' });
    const curl = curlExample({ endpoint: '/api/deployments/x/predict' }, model());
    expect(curl).toContain('"tumor_nodul":"multinodular"');
    expect(curl).not.toContain('tumor_nodul_multinodular');
    expect(pythonCallExample({ endpoint: '/x' }, model())).toContain('rows = [{"age": 40, "tumor_nodul": "multinodular"}]');
  });
});

describe('小樣本的 AUC（G4B-01）', () => {
  it('每折只有幾位病人時，低 AUC 說「樣本太少，指標不穩定」', () => {
    expect(grade('auc', 0.4, undefined, 4)).toMatch(/^樣本太少，指標不穩定/);
    expect(grade('auc', 0.4, undefined, 200)).toMatch(/^比亂猜還差/);
    expect(grade('auc', 0.84, undefined, 4)).toBe('良好，但樣本太少，指標不穩定（只用 4 人評估）');
    expect(grade('auc', 0.84, undefined, 16)).toBe('良好');
    const run = { kind: 'tabular_classification', executor: 'template', metrics: { rows: { train: 20, validation: 0, test: 5 },
      cv: { folds: 5, rows: 20, auc: { mean: 0.4, std: 0.2, values: [] } } } } as unknown as TrainingRun;
    expect(verdict(run)?.text).toMatch(/^樣本太少，指標不穩定（只用 4 人評估/);
  });
});

describe('特徵名稱與設定（G4B-05、G4B-11）', () => {
  it('One-Hot 欄寫成「欄位＝值」，有中文名稱時用中文', () => {
    const run = { config: { tabular: { target: 't', features: [], algorithm: 'x', steps: [{ id: 'onehot', columns: ['tumor_nodul', 'ps_bclc'], params: {} }], labels: LABELS } } } as unknown as TrainingRun;
    expect(featureText(run, 'tumor_nodul_multinodular')).toBe('腫瘤數目＝multinodular');
    expect(featureText(run, 'ps_bclc_0_0_1-2_1')).toBe('ps_bclc＝0_0_1-2_1');
    expect(featureText(run, 'age')).toBe('age');
  });
  it('顯示名稱表單與依欄位切分', () => {
    expect(parsePairs('1＝兩年內死亡\n0=兩年後仍存活\n\nx＝')).toEqual({ '1': '兩年內死亡', '0': '兩年後仍存活' });
    expect(labelsFromForm({ targetLabel: '', classLabels: '', columnLabels: '' })).toBeUndefined();
    expect(labelsFromForm({ targetLabel: ' 兩年內死亡 ', classLabels: '1＝兩年內死亡', columnLabels: '' }))
      .toEqual({ target: '兩年內死亡', classes: { '1': '兩年內死亡' } });
    expect(splitByText({ method: 'kfold', folds: 5, split_by: 'column', split_column: 'split' })).toBe('依欄位「split」切分（資料已標好 train／validation／test）');
  });
});
