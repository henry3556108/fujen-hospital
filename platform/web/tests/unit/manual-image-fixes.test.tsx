// 手冊重拍發現的影像問題：歷次訓練比較的測試集判斷與資料版本寫法、設定的標註資料集讀取、影像結果的單位（張）。
import { describe, expect, it } from 'vitest';
import { CATALOGUE } from '../../src/mocks/training';
import { dataVersionText, sameTestData } from '../../src/pages/models/keyMetrics';
import { labelDatasetIdOf, type TrainingConfig, type TrainingRun, type TrainingSetting } from '../../src/pages/training/api';
import { baselineSentence, countUnit, plainSentence, sourcesOf, warnings } from '../../src/pages/training/metrics';
import { configFromForm, formFromSetting } from '../../src/pages/training/settingForm';

const imageConfig = (source: Record<string, unknown> = {}): TrainingConfig =>
  ({
    version: 1, kind: 'image_classification', split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 42,
    source: { type: 'dicom', studies: 'all', label_source: { provider: 'annotations' }, ...source },
    image: { resize: [224, 224], labels: null }, augmentation: {}, hyperparameters: {},
  }) as unknown as TrainingConfig;

const run = (over: Partial<TrainingRun>): TrainingRun =>
  ({ id: 1, kind: 'image_classification', executor: 'template', seed: 42, dataset_version_id: 5, config: imageConfig(),
     label_dataset: null, metrics: {}, ...over }) as unknown as TrainingRun;

describe('歷次訓練結果比較', () => {
  it('同一個資料版本、切分與種子＝相同測試集，不論有沒有記到標註資料集', () => {
    // 正式機 #16（記到標註資料集第 1 版）與 #17（設定被存掉標註資料集，但凍結出同一個資料版本 #5）
    const a = run({ id: 16, label_dataset: { id: 5, name: '胸部 CT', version: 1 } });
    const b = run({ id: 17 });
    expect(sameTestData(a, b)).toBe(true);
    expect(sameTestData(a, run({ id: 18, dataset_version_id: 6 }))).toBe(false);
    expect(sameTestData(a, run({ id: 19, seed: 7 }))).toBe(false);
    const otherSplit = imageConfig();
    otherSplit.split = { train: 0.7, validation: 0.1, test: 0.2 };
    expect(sameTestData(a, run({ id: 20, config: otherSplit }))).toBe(false);
  });

  it('資料版本一律以「#編號」開頭，標註資料集放括號補充', () => {
    expect(dataVersionText(run({ label_dataset: { id: 5, name: '胸部 CT', version: 1 } }))).toBe('#5（標註資料集「胸部 CT」第 1 版）');
    expect(dataVersionText(run({}))).toBe('#5');
  });
});

describe('訓練設定的標註資料集', () => {
  const setting = (config: TrainingConfig) => ({ id: 16, name: 's', kind: config.kind, config }) as unknown as TrainingSetting;

  it('伺服器存在 source.label_dataset_id：編輯表單讀得到，存回去不會掉', () => {
    const config = imageConfig({ label_dataset_id: 5 });
    expect(labelDatasetIdOf(config)).toBe(5);
    const form = formFromSetting(CATALOGUE, setting(config));
    expect(form.labelDatasetId).toBe('5');
    expect(labelDatasetIdOf(configFromForm(CATALOGUE, form))).toBe(5);
  });

  it('頂層的 label_dataset_id（前端組的設定）也認得；沒有就是 null', () => {
    expect(labelDatasetIdOf({ ...imageConfig(), label_dataset_id: 3 })).toBe(3);
    expect(labelDatasetIdOf(imageConfig())).toBeNull();
    expect(formFromSetting(CATALOGUE, setting(imageConfig())).labelDatasetId).toBe('');
  });
});

describe('六-8 保留 Target 的標記', () => {
  const tabularSetting = (keep?: string) => ({ id: 3, name: 'reg', kind: 'tabular_regression', config: {
    version: 1, kind: 'tabular_regression', split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 42,
    source: { type: 'tabular', dataset_id: 1 }, hyperparameters: {},
    tabular: { target: 'sbp', features: ['age'], steps: [], algorithm: 'random_forest', ...(keep ? { keep_target: keep } : {}) },
  } }) as unknown as TrainingSetting;

  it('修改設定存回去不會掉；改成資料集的 Target 後不再帶標記；沒有標記就不帶', () => {
    const form = formFromSetting(CATALOGUE, tabularSetting('diagnosis'));
    expect(form.keepTarget).toBe('diagnosis');
    expect(configFromForm(CATALOGUE, form).tabular!.keep_target).toBe('diagnosis');
    expect(configFromForm(CATALOGUE, { ...form, target: 'diagnosis' }).tabular).not.toHaveProperty('keep_target');
    expect(configFromForm(CATALOGUE, formFromSetting(CATALOGUE, tabularSetting())).tabular).not.toHaveProperty('keep_target');
  });
});

describe('結果的單位：影像是「張」，結構式是「人」', () => {
  const metrics = { samples: { train: 60, validation: 20, test: 20 }, labels: { majority: 'normal' },
                    test: { accuracy: 0.8, baseline_accuracy: 0.5 } };

  it('影像分類', () => {
    const r = run({ metrics });
    expect(countUnit(r).unit).toBe('張');
    expect(plainSentence(r, 'test', 'accuracy', 0.8)).toBe('測試集的 20 張中猜對 16 張');
    expect(plainSentence(r, 'test', 'baseline_accuracy', 0.5)).toBe('如果測試集每張都猜「normal」，20 張中會猜對 10 張');
    expect(plainSentence(r, 'test', 'sensitivity', 0.9)).toContain('的影像，模型抓到 90%');
    expect(warnings(r).join('\n')).toContain('測試集只有 20 張，1 張猜對或猜錯就差 5%');
    expect(baselineSentence(r, sourcesOf(r)[0])).toMatch(/^比較基準：每張都猜「normal」/);
  });

  it('結構式維持以病人為單位', () => {
    const r = run({ kind: 'tabular_classification', metrics: { ...metrics, samples: undefined, rows: { train: 60, validation: 20, test: 20 } } });
    expect(plainSentence(r, 'test', 'accuracy', 0.8)).toBe('測試集的 20 人中猜對 16 人');
    expect(plainSentence(r, 'test', 'baseline_accuracy', 0.5)).toBe('如果測試集每個人都猜「normal」，20 人中會猜對 10 人');
    expect(warnings(r).join('\n')).toContain('測試集只有 20 人，1 人猜對或猜錯就差 5%');
  });
});
