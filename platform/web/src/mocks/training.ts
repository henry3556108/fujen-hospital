// MSW：建模管理與 AI 模型部署（/api/projects/:pid/training/*、/models/:mid/download、/deployments）。
// 路徑、權限、狀態碼、錯誤訊息照 platform/api/app/training；設定的正規化照 config.py（存檔 → 重新載入逐欄相同）。
// 只在 dev server 與單元測試使用。
//
// 訓練狀態：送出後是「等待中」；之後查詢（清單或單筆）第 2 次變執行中、第 3 次完成，每個狀態至少停留 trainingMockOptions.stepMs。
// 設定名稱含「失敗」的訓練會以失敗結束，用來示範失敗訊息。
// 設定名稱含「記憶體不足」的 GPU 訓練實際要用「第一次宣告的 VRAM × 1.1」：宣告的比它小就以 VRAM_OOM 失敗並給建議值（× 1.15，進位到 GB），
// 用建議值重新送出就會成功（docs/specs/gpu-ticket-vram.md 9.5）。
import { http, HttpResponse } from 'msw';
import type { Model } from '../pages/inference/api';
import type {
  Catalogue,
  Charts,
  Deployment,
  ParamSpec,
  RunStatus,
  TrainingConfig,
  TrainingKind,
  TrainingRun,
  TrainingSetting,
  ValidationMethod,
} from '../pages/training/api';
import { labelDatasetIdOf } from '../pages/training/api';
import { models as projectModels, storeOnline } from './inference';
import { API, authUser, detail, isoNow, json, jsonBody, moduleState, noContent, requireProject } from './support';
import { gpuRequestRejection, suggestedVram, trainingGpu } from './scheduling';
import { mockDb } from './handlers';
import { dropDeploymentLocks, dropStages, lockedChange, lockedStages } from './trainingStages';

const P = `${API}/projects/:pid`;

// ---------------------------------------------------------------- 設定的正規化（照 config.py）

const IMAGE_KINDS: TrainingKind[] = ['image_classification', 'image_segmentation', 'image_detection'];
const TABULAR_KINDS: TrainingKind[] = ['tabular_classification', 'tabular_regression'];
const KIND_NAMES: Record<TrainingKind, string> = {
  image_classification: '影像分類', image_segmentation: '影像分割', image_detection: '物件偵測',
  tabular_classification: '結構式資料分類', tabular_regression: '結構式資料迴歸',
};
const FORMAT = (kind: TrainingKind) => (kind.startsWith('image_') ? 'h5' : 'pkl');
const SOURCE_TYPES: Record<TrainingKind, string[]> = {
  image_classification: ['dicom'], image_detection: ['dicom'], image_segmentation: ['files', 'dicom'],
  tabular_classification: ['tabular'], tabular_regression: ['tabular'],
};
type Spec = [title: string, type: 'int' | 'float' | 'bool' | 'choice', min: number | null, max: number | null, def: number | boolean | string | null];
const AUGMENTATION: Record<string, Spec> = {
  rotation_range: ['旋轉角度範圍（度）', 'float', 0, 360, 0],
  width_shift_range: ['寬度位移比例', 'float', 0, 1, 0],
  height_shift_range: ['長度位移比例', 'float', 0, 1, 0],
  shear_range: ['Shear 角度範圍（度）', 'float', 0, 89, 0],
  zoom_range: ['Zoom 比例範圍', 'float', 0, 0.99, 0],
  horizontal_flip: ['水平翻轉', 'bool', null, null, false],
  vertical_flip: ['垂直翻轉', 'bool', null, null, false],
};
// 影像的骨幹網路（選項型參數，照 config.py 的 BACKBONE_NAMES）：第一個是該種類的預設值
const BACKBONE_NAMES: Record<string, string> = {
  densenet121: 'DenseNet121（ImageNet 預訓練）',
  efficientnetb0: 'EfficientNetB0（ImageNet 預訓練，較小、較快）',
  resnet50: 'ResNet50（ImageNet 預訓練）',
  simple: '簡易小模型（不預訓練，只適合快速測試）',
};
const CHOICES: Record<string, string[]> = {};
function imageHyper(kind: string, backbones: string[], epochs: number, batch: number): Record<string, Spec> {
  CHOICES[kind] = backbones;
  return {
    backbone: ['骨幹網路', 'choice', null, null, backbones[0]!],
    epochs: ['訓練回合數', 'int', 1, 1000, epochs],
    batch_size: ['批次大小', 'int', 1, 1024, batch],
    learning_rate: ['學習率', 'float', 1e-7, 1, 0.0001],
    freeze_epochs: ['先凍結骨幹的回合數', 'int', 0, 1000, 2],
    filters: ['卷積濾波器數（簡易小模型）', 'int', 1, 256, 8],
    augmentation_copies: ['每張影像的增強份數', 'int', 0, 10, 1],
  };
}
const FOREST: Record<string, Spec> = {
  n_estimators: ['樹的數量', 'int', 1, 2000, 50],
  max_depth: ['最大深度', 'int', 1, 100, null],
  min_samples_leaf: ['葉節點最少樣本數', 'int', 1, 1000, 1],
};
const BOOSTING: Record<string, Spec> = {
  n_estimators: ['樹的數量', 'int', 1, 2000, 50],
  learning_rate: ['學習率', 'float', 1e-4, 10, 0.1],
  max_depth: ['最大深度', 'int', 1, 32, 3],
};
// 與 platform/api/app/training/config.py 的 ALGORITHMS 相同
const HIST_BOOSTING: Record<string, Spec> = {
  n_estimators: ['樹的數量', 'int', 1, 2000, 100],
  learning_rate: ['學習率', 'float', 1e-4, 10, 0.1],
  max_depth: ['最大深度', 'int', 1, 100, null],
  min_samples_leaf: ['葉節點最少樣本數', 'int', 1, 1000, 20],
};
const EXTRA_TREES: Record<string, Spec> = { ...FOREST, n_estimators: ['樹的數量', 'int', 1, 2000, 100] };
const KNN: Record<string, Spec> = {
  n_neighbors: ['參考的鄰居數（K）', 'int', 1, 200, 5],
  distance_weighting: ['越近的鄰居越重要', 'bool', null, null, false],
};
const MLP: Record<string, Spec> = {
  hidden_units: ['神經元數量', 'int', 1, 1024, 64],
  alpha: ['正則化強度', 'float', 0, 10, 0.0001],
  max_iter: ['最大迭代次數', 'int', 10, 100000, 500],
};
const ALGORITHMS: Partial<Record<TrainingKind, Record<string, Record<string, Spec>>>> = {
  tabular_classification: {
    logistic_regression: { C: ['正則化強度的倒數', 'float', 1e-6, 1e6, 1], max_iter: ['最大迭代次數', 'int', 10, 100000, 1000] },
    random_forest: FOREST,
    gradient_boosting: BOOSTING,
    hist_gradient_boosting: HIST_BOOSTING,
    extra_trees: EXTRA_TREES,
    svm: { C: ['正則化強度的倒數', 'float', 1e-6, 1e6, 1] },
    knn: KNN,
    naive_bayes: { var_smoothing: ['平滑量', 'float', 1e-15, 1, 1e-9] },
    mlp: MLP,
  },
  tabular_regression: {
    linear_regression: { fit_intercept: ['包含截距', 'bool', null, null, true] },
    random_forest: FOREST,
    gradient_boosting: BOOSTING,
    ridge: { alpha: ['正則化強度', 'float', 0, 1e6, 1] },
    lasso: { alpha: ['正則化強度', 'float', 1e-6, 1e6, 0.1] },
    hist_gradient_boosting: HIST_BOOSTING,
    extra_trees: EXTRA_TREES,
    svm: { C: ['正則化強度的倒數', 'float', 1e-6, 1e6, 1], epsilon: ['容許誤差', 'float', 0, 10, 0.1] },
    knn: KNN,
    mlp: MLP,
  },
};
const HYPER: Partial<Record<TrainingKind, Record<string, Spec>>> = {
  image_classification: imageHyper('image_classification', ['densenet121', 'efficientnetb0', 'resnet50', 'simple'], 20, 16),
  image_segmentation: imageHyper('image_segmentation', ['resnet50', 'efficientnetb0', 'densenet121', 'simple'], 30, 8),
  image_detection: {
    ...imageHyper('image_detection', ['resnet50', 'efficientnetb0', 'densenet121', 'simple'], 40, 8),
    max_boxes: ['每張影像最多方框數', 'int', 1, 100, 5],
    score_threshold: ['方框信心門檻', 'float', 0.01, 0.99, 0.3],
  },
};
// 白話說明與是否收在進階設定（照 config.py 的 PARAM_HELP）
const PARAM_HELP: Record<string, [help: string, advanced: boolean]> = {
  backbone: ['模型的主體。預訓練網路已經用上百萬張一般照片（ImageNet）學過辨認邊緣、紋理、形狀，再用您的影像微調，資料少時也比從頭訓練好得多。分類建議 DenseNet121（胸部 X 光等常用），分割與偵測建議 ResNet50；EfficientNetB0 較小、較快。「簡易小模型」不預訓練，只適合確認流程。使用預訓練網路時 Resize 建議 224×224 或 256×256（分割與偵測必須是 32 的倍數）。', false],
  epochs: ['模型把全部訓練影像看過幾遍。太少學不會，太多可能只記住訓練集；先用預設值試跑，再視結果調整（常見 10～50）。', false],
  batch_size: ['一次交給模型幾張影像。電腦記憶體不足時調小；一般用預設值即可。', true],
  learning_rate: ['每一步修正模型的幅度。太大學得不穩，太小學得很慢；一般用預設值即可。', true],
  filters: ['只用於「簡易小模型」：每一層找幾種影像特徵。越大越能學複雜的影像，但需要更多資料與時間；一般用預設值。', true],
  freeze_epochs: ['使用預訓練網路時，前幾回合先固定網路主體、只訓練最後新加的部分，之後才整個模型一起微調，避免一開始的大誤差把預訓練學到的特徵破壞掉。一般用預設值 2；設 0 代表一開始就整個微調。', true],
  augmentation_copies: ['每張原始影像另外產生幾份「資料增強」後的影像。資料少時可設 1～3；設 0 代表不增強。', false],
  max_boxes: ['每張影像最多找出幾個方框。請設成一張影像中病灶可能出現的最多數量。', false],
  score_threshold: ['模型對方框的把握（0～1）高於這個值才畫出來。調低會找到更多方框但誤報變多，調高則相反；一般用 0.3。', true],
  C: ['數值越小，模型越保守、越不容易只記住訓練集；一般用預設值 1。', true],
  max_iter: ['模型最多計算幾輪來找答案。訓練輸出出現「未收斂」時再調大；一般用預設值。', true],
  n_estimators: ['用幾棵決策樹一起判斷。越多通常越穩定但訓練越久；建議 50～300。', false],
  max_depth: ['每棵樹最多連續問幾個問題。越深越能抓細節，但容易只記住訓練集；留白代表不限制，梯度提升建議 2～5。', true],
  min_samples_leaf: ['每個最後分組至少要有幾筆資料。調大可避免被少數特殊個案帶偏；資料多時可設 5～20。', true],
  fit_intercept: ['一般保持勾選。只有確定所有特徵都是 0 時結果也應該是 0，才取消。', true],
  alpha: ['數值越大，模型越保守、越不容易只記住訓練資料（Lasso 還會把沒用的特徵直接排除）。一般用預設值；Lasso 的預測都接近平均值時調小。', true],
  epsilon: ['預測與實際的差距在這個範圍內就不計較（以目標值的標準差為單位，0.1 約是一成）；一般用預設值。', true],
  n_neighbors: ['預測時參考幾位特徵最相近的病人。太少容易被個案帶偏，太多會變得太籠統；常見 5～15。', false],
  distance_weighting: ['勾選時，越相近的病人影響越大；不勾選時參考的病人一樣重要。一般不勾選。', true],
  var_smoothing: ['避免某個特徵的變化太小時算不出來的保險值；一般用預設值，不需要調整。', true],
  hidden_units: ['神經網路的大小。越大越能學複雜的關係，但需要更多資料、也更容易只記住訓練資料；資料只有幾百筆時建議 16～64。', false],
  rotation_range: ['可填 0～360。每張增強影像隨機旋轉「負設定值～正設定值」之間的角度（例如 15 = 順、逆時針各最多 15 度），模擬擺位不同；設 0 代表不旋轉，180 以上代表任何角度都可能出現，360 代表 0～360 度任意角度機會均等。一般建議 0～15 度。', false],
  width_shift_range: ['隨機左右移動影像的最大比例（0.1 = 寬度的 10%）；建議 0～0.1。', false],
  height_shift_range: ['隨機上下移動影像的最大比例（0.1 = 高度的 10%）；建議 0～0.1。', false],
  shear_range: ['隨機把影像斜向拉扯的最大角度；一般用 0，最多 10 度。', false],
  zoom_range: ['隨機放大縮小的比例（0.1 = 90%～110%）；建議 0～0.2。', false],
  horizontal_flip: ['隨機左右翻轉。左右對稱、左右不影響判讀的影像才勾選。', false],
  vertical_flip: ['隨機上下翻轉。多數醫學影像不適合，一般不勾選。', false],
};
const VALIDATION_METHODS: ValidationMethod[] = [
  { method: 'holdout', name: '固定比例分群', help: '依上面的比例把資料分成訓練、驗證、測試三份，訓練一次。速度快，資料多（數千筆以上）時建議使用。' },
  {
    method: 'kfold', name: 'K 折交叉驗證',
    help: '先保留測試集，其餘資料平均分成 K 份，輪流拿一份檢查、其他份訓練，共訓練 K 次再取平均。結果比較穩定，資料少（幾百筆）時建議使用；K 通常用 5。',
    folds: { minimum: 2, maximum: 10, default: 5 },
  },
];
const FAKE_HYPER: Record<string, Spec> = { fake_sleep_seconds: ['fake-trainer 等待秒數', 'float', 0, 600, null] };

class ConfigError extends Error {}
type Obj = Record<string, unknown>;

function dict(value: unknown, title: string): Obj {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`「${title}」格式錯誤，必須是物件`);
  return value as Obj;
}

function number(value: unknown, type: Spec[1], title: string, low: number | null, high: number | null): number | boolean {
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new ConfigError(`「${title}」必須是 true 或 false`);
    return value;
  }
  if (typeof value !== 'number' || Number.isNaN(value)) throw new ConfigError(`「${title}」必須是數值`);
  if (type === 'int' && !Number.isInteger(value)) throw new ConfigError(`「${title}」必須是整數`);
  if ((low !== null && value < low) || (high !== null && value > high)) throw new ConfigError(`「${title}」必須介於 ${low} 與 ${high} 之間`);
  return value;
}

function unknownKeys(raw: Obj, allowed: string[]) {
  return Object.keys(raw).filter((k) => !allowed.includes(k)).sort();
}

function augmentation(value: unknown) {
  const raw = dict(value, '資料增強');
  const extra = unknownKeys(raw, Object.keys(AUGMENTATION));
  if (extra.length) throw new ConfigError(`不支援的資料增強設定：${extra.join('、')}`);
  return Object.fromEntries(
    Object.entries(AUGMENTATION).map(([k, [title, type, low, high, def]]) => [k, k in raw ? number(raw[k], type, title, low, high) : def]),
  ) as Record<string, number | boolean>;
}

function split(value: unknown) {
  let raw = dict(value, '資料分群');
  if (Object.keys(raw).length === 0) raw = { train: 0.6, validation: 0.2, test: 0.2 };
  const extra = unknownKeys(raw, ['train', 'validation', 'test']);
  if (extra.length) throw new ConfigError(`資料分群只能有 train、validation、test，多了：${extra.join('、')}`);
  const out = Object.fromEntries(
    (['train', 'validation', 'test'] as const).map((k) => [k, number(raw[k] ?? 0, 'float', `資料分群 ${k}`, 0, 1) as number]),
  ) as { train: number; validation: number; test: number };
  if (out.train <= 0) throw new ConfigError('訓練集比例必須大於 0');
  if (Math.abs(out.train + out.validation + out.test - 1) > 1e-6) throw new ConfigError('訓練、驗證、測試的比例總和必須等於 1');
  return out;
}

function choice(value: unknown, title: string, choices: string[]): string {
  if (typeof value !== 'string' || !choices.includes(value)) {
    throw new ConfigError(`「${title}」必須是以下其中之一：${choices.map((c) => `${c}（${BACKBONE_NAMES[c] ?? c}）`).join('、')}`);
  }
  return value;
}

function hyperparameters(value: unknown, allowed: Record<string, Spec>, kind?: string) {
  const raw = dict(value, '超參數');
  const all = { ...allowed, ...FAKE_HYPER };
  const extra = unknownKeys(raw, Object.keys(all));
  if (extra.length) throw new ConfigError(`不支援的超參數：${extra.join('、')}（可用：${Object.keys(all).join('、')}）`);
  const out: Record<string, number | boolean | string> = {};
  for (const [k, [title, type, low, high, def]] of Object.entries(all)) {
    if (raw[k] !== undefined && raw[k] !== null) {
      out[k] = type === 'choice' ? choice(raw[k], title, CHOICES[kind ?? ''] ?? []) : number(raw[k], type, title, low, high);
    } else if (def !== null && !(k in FAKE_HYPER)) out[k] = def;
  }
  return out;
}

function validation(value: unknown, kind?: string) {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new ConfigError('「驗證方式」格式錯誤，必須是物件');
  const raw = (value ?? { method: 'holdout' }) as Obj;
  const extra = unknownKeys(raw, ['method', 'folds', 'split_by', 'group_column']);
  if (extra.length) throw new ConfigError(`不支援的驗證方式設定：${extra.join('、')}`);
  const method = raw.method ?? 'holdout';
  // 切分方式（與 API 相同）：隨機不寫進設定
  const splitBy = (raw.split_by ?? 'random') as string;
  if (!['random', 'stratified', 'group'].includes(splitBy)) throw new ConfigError('切分方式 split_by 必須是：random、stratified、group');
  if (splitBy !== 'group' && raw.group_column != null) throw new ConfigError('只有「依欄位分組切分」（split_by = group）需要分組欄位（group_column）');
  if (splitBy === 'stratified' && kind !== undefined && kind !== 'tabular_classification') throw new ConfigError('依 Target 分層切分只能用在結構式分類；迴歸請改用隨機或依欄位分組切分');
  if (splitBy === 'group' && (typeof raw.group_column !== 'string' || !raw.group_column.trim())) throw new ConfigError('依欄位分組切分必須選擇分組欄位（group_column），例如病歷號');
  const split = splitBy === 'stratified' ? { split_by: 'stratified' as const } : splitBy === 'group' ? { split_by: 'group' as const, group_column: (raw.group_column as string).trim() } : {};
  if (method === 'holdout') {
    if ('folds' in raw) throw new ConfigError('固定比例分群不需要折數（folds），要用 K 折請把 method 設為 kfold');
    return { method: 'holdout' as const, ...split };
  }
  if (method === 'kfold') return { method: 'kfold' as const, folds: number(raw.folds ?? 5, 'int', '交叉驗證折數（K）', 2, 10) as number, ...split };
  throw new ConfigError('驗證方式 method 必須是 holdout（固定比例分群）或 kfold（K 折交叉驗證）');
}

function labels(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v.trim())) throw new ConfigError('Label 清單必須是非空字串的清單');
  const out = (value as string[]).map((v) => v.trim());
  if (new Set(out).size !== out.length) throw new ConfigError('Label 清單有重複的名稱');
  return out;
}

function image(value: unknown, kind: TrainingKind) {
  const raw = dict(value, '影像設定');
  const extra = unknownKeys(raw, ['resize', 'labels']);
  if (extra.length) throw new ConfigError(`不支援的影像設定：${extra.join('、')}`);
  const resizeRaw = raw.resize ?? [32, 32];
  if (!Array.isArray(resizeRaw) || resizeRaw.length !== 2) throw new ConfigError('Resize 必須是 [高, 寬]');
  const resize = resizeRaw.map((v) => number(v, 'int', 'Resize', 8, 1024) as number);
  if (kind === 'image_segmentation' && (resize[0] % 2 || resize[1] % 2)) throw new ConfigError('影像分割的 Resize 高與寬必須是偶數');
  const names = labels(raw.labels);
  if (kind === 'image_segmentation' && !names?.length) {
    throw new ConfigError('影像分割必須指定前景類別名稱（image.labels，順序對應遮罩值 1、2、…）');
  }
  if (kind === 'image_classification' && names !== null && names.length < 2) throw new ConfigError('影像分類至少需要 2 種 Label');
  return { resize, labels: names };
}

function selection(value: unknown, title: string): 'all' | string[] {
  if (value === undefined || value === null || value === 'all') return 'all';
  if (!Array.isArray(value) || !value.length || !value.every((v) => typeof v === 'string' && v)) {
    throw new ConfigError(`「${title}」必須是 "all" 或非空的清單`);
  }
  if (new Set(value).size !== value.length) throw new ConfigError(`「${title}」有重複的項目`);
  return [...(value as string[])].sort();
}

function source(value: unknown, kind: TrainingKind) {
  const raw = dict(value, '資料來源');
  const type = raw.type as string;
  if (!SOURCE_TYPES[kind].includes(type)) throw new ConfigError(`${KIND_NAMES[kind]}的資料來源 type 必須是：${SOURCE_TYPES[kind].join('、')}`);
  if (type === 'tabular') {
    if (typeof raw.dataset_id !== 'number' || !Number.isInteger(raw.dataset_id)) throw new ConfigError('請指定結構式資料集（source.dataset_id）');
    return { type, dataset_id: raw.dataset_id };
  }
  if (type === 'files') {
    if (raw.format !== 'nifti' && raw.format !== 'itk') throw new ConfigError('資料來源 format 必須是 nifti 或 itk');
    return { type, format: raw.format, cases: selection(raw.cases, '病例清單') };
  }
  const ls = dict(raw.label_source, '標註來源');
  const provider = Object.keys(ls).length ? ls.provider : 'makesense';
  if (typeof provider !== 'string' || !provider) throw new ConfigError('請指定標註來源（label_source.provider）');
  const label_source: Obj = { provider };
  if (provider === 'inline') {
    if (!['study', 'accession', 'sop'].includes(ls.by as string)) throw new ConfigError('inline 標註的 by 必須是 study、accession 或 sop');
    const values = ls.values as Record<string, string>;
    if (!values || typeof values !== 'object' || !Object.keys(values).length) throw new ConfigError('inline 標註的 values 必須是「識別碼 → Label」的對照');
    label_source.by = ls.by;
    label_source.values = Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return { type, studies: selection(raw.studies, '研究清單'), label_source };
}

function tabular(value: unknown, kind: TrainingKind) {
  const raw = dict(value, '結構式設定');
  const extra = unknownKeys(raw, ['target', 'features', 'steps', 'algorithm', 'missing', 'keep_target']);
  if (extra.length) throw new ConfigError(`不支援的結構式設定：${extra.join('、')}`);
  const algorithms = ALGORITHMS[kind]!;
  const algorithm = (raw.algorithm as string) || Object.keys(algorithms)[0];
  if (!(algorithm in algorithms)) throw new ConfigError(`${KIND_NAMES[kind]}可用的演算法：${Object.keys(algorithms).join('、')}`);
  if (typeof raw.target !== 'string' || !raw.target) throw new ConfigError('請指定 Target 欄位（Target）');
  const features = raw.features;
  if (!Array.isArray(features) || features.length === 0) throw new ConfigError('請至少選擇一個 Feature 欄位（Feature）');
  if (features.includes(raw.target)) throw new ConfigError(`Target 欄位「${raw.target}」不可同時作為 Feature 欄位`);
  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  const missing = raw.missing;
  if (missing !== undefined && missing !== 'impute' && missing !== 'drop') throw new ConfigError('缺值處理必須是 impute（補值）或 drop（不使用有缺值的病人）');
  const keep = raw.keep_target;
  if (keep !== undefined && (typeof keep !== 'string' || keep.length > 200)) throw new ConfigError('保留 Target 的標記（keep_target）必須是 200 字以內的欄位名稱');
  const keepTarget = typeof keep === 'string' && keep.trim() && keep.trim() !== raw.target ? { keep_target: keep.trim() } : {};
  return { value: { target: raw.target, features: [...features], steps, algorithm, ...(missing ? { missing } : {}), ...keepTarget }, allowed: algorithms[algorithm] };
}

export function normalise(data: unknown): TrainingConfig {
  const raw = dict(data, '訓練設定');
  const extra = unknownKeys(raw, ['version', 'kind', 'source', 'split', 'seed', 'validation', 'image', 'tabular', 'augmentation', 'hyperparameters']);
  if (extra.length) throw new ConfigError(`不支援的設定欄位：${extra.join('、')}`);
  if ((raw.version ?? 1) !== 1) throw new ConfigError(`不支援的設定版本：${String(raw.version)}`);
  const kind = raw.kind as TrainingKind;
  if (![...IMAGE_KINDS, ...TABULAR_KINDS].includes(kind)) throw new ConfigError(`訓練種類必須是：${[...IMAGE_KINDS, ...TABULAR_KINDS].join('、')}`);
  const out: Obj = { version: 1, kind, source: source(raw.source, kind), split: split(raw.split),
    seed: number(raw.seed ?? 42, 'int', '隨機種子', 0, 2 ** 31 - 1) };
  if (IMAGE_KINDS.includes(kind)) {
    if (raw.tabular) throw new ConfigError('影像訓練不可帶結構式設定（tabular）');
    if (raw.validation !== undefined && raw.validation !== null) throw new ConfigError('影像訓練目前只支援固定比例分群，不可設定驗證方式（validation）');
    out.image = image(raw.image, kind);
    out.augmentation = augmentation(raw.augmentation);
    out.hyperparameters = hyperparameters(raw.hyperparameters, HYPER[kind]!, kind);
  } else {
    if (raw.image || raw.augmentation) throw new ConfigError('結構式訓練不可帶影像設定或資料增強');
    out.validation = validation(raw.validation, kind);
    const t = tabular(raw.tabular, kind);
    out.tabular = t.value;
    out.hyperparameters = hyperparameters(raw.hyperparameters, t.allowed);
  }
  return out as unknown as TrainingConfig;
}

const describe = (params: Record<string, Spec>, kind?: string): ParamSpec[] =>
  Object.entries(params).map(([name, [title, type, minimum, maximum, def]]) => ({
    name, title, type, minimum, maximum, default: def ?? (type === 'bool' ? false : null),
    help: PARAM_HELP[name]?.[0] ?? '', advanced: PARAM_HELP[name]?.[1] ?? false,
    ...(type === 'choice' ? { minimum: null, maximum: null, choices: (CHOICES[kind ?? ''] ?? []).map((value) => ({ value, title: BACKBONE_NAMES[value] ?? value })) } : {}),
  }));

const SPLIT_BY: { split_by: 'random' | 'stratified' | 'group'; name: string; help: string; kinds?: string[] }[] = [
  { split_by: 'random', name: '隨機切分', help: '依隨機種子打散後照比例切分。資料多、各類別人數差不多時使用。' },
  { split_by: 'stratified', name: '依 Target 分層切分', kinds: ['tabular_classification'],
    help: '每一份（訓練、驗證、測試）裡各類別的比例都和全體相同。類別人數差很多（例如陽性只有 10%）時建議使用。' },
  { split_by: 'group', name: '依欄位分組切分（例如同一位病人）',
    help: '選一個欄位（例如病歷號）；同一個值的列一定分在同一份，避免同一位病人的多次就診同時出現在訓練與測試，使分數偏高。' },
];

export const CATALOGUE: Catalogue = {
  kinds: [...IMAGE_KINDS, ...TABULAR_KINDS].map((kind) => ({
    kind, name: KIND_NAMES[kind], model_format: FORMAT(kind), source_types: SOURCE_TYPES[kind] as ('dicom' | 'files' | 'tabular')[],
    ...(HYPER[kind]
      ? { hyperparameters: describe(HYPER[kind]!, kind) }
      : {
          algorithms: Object.entries(ALGORITHMS[kind]!).map(([name, p]) => ({ name, hyperparameters: describe(p) })),
          validation_methods: VALIDATION_METHODS,
          split_by: SPLIT_BY.filter((m) => !m.kinds || m.kinds.includes(kind)).map(({ kinds: _k, ...m }) => m),
        }),
  })),
  augmentation: describe(AUGMENTATION),
  default_split: { train: 0.6, validation: 0.2, test: 0.2 },
  executors: ['template', 'fake'],
};

// ---------------------------------------------------------------- 狀態

interface StoredRun extends TrainingRun {
  ticks: number;
  fail: boolean;
  /** 上一次狀態改變的時間（毫秒） */
  changedMs: number;
  /** 模擬實際需要的 VRAM（MiB）；宣告比它小就記憶體不足 */
  vramNeed?: number;
}

interface StoredModel extends Model {
  project_id: number;
}

interface State {
  settings: TrainingSetting[];
  runs: StoredRun[];
  models: StoredModel[];
  deployments: Deployment[];
  nextSetting: number;
  nextRun: number;
  nextModel: number;
  nextDeployment: number;
}

const seed = (): State => ({ settings: [], runs: [], models: [], deployments: [], nextSetting: 1, nextRun: 1, nextModel: 1, nextDeployment: 1 });
const state = () => moduleState('training', seed);

/** 測試用：直接看或改模擬狀態。 */
export function trainingMock(): State {
  return state();
}

/** 在這個模擬裡訓練完成的模型（推論服務管理的模型清單也會列出）。 */
export function trainedModels(projectId: number): Model[] {
  return state().models.filter((m) => m.project_id === projectId).map(({ project_id: _p, ...m }) => m);
}

const slug = (name: string) => name.replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^-+|-+$/g, '') || 'model';

/** 與 API 的 content_disposition 相同：filename* 保留中文，filename 是英數字備用名稱。 */
export function contentDisposition(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const [stem, ext] = dot >= 0 ? [filename.slice(0, dot), filename.slice(dot + 1)] : [filename, ''];
  const asciiStem = stem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'download';
  const asciiExt = ext.replace(/[^A-Za-z0-9]+/g, '');
  const fallback = asciiExt ? `${asciiStem}.${asciiExt}` : asciiStem;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const r4 = (v: number) => Number(v.toFixed(4));

function metricsFor(run: StoredRun): Record<string, unknown> {
  const { kind, id } = run;
  const score = r4(0.7 + ((id * 37) % 25) / 100);
  const samples = { train: 6, validation: 2, test: 2 };
  const kfold = run.config.validation?.method === 'kfold' ? run.config.validation.folds : 0;
  const cv = (names: [string, number][]) => ({
    method: 'kfold', folds: kfold, stratified: kind === 'tabular_classification', rows: 80,
    ...Object.fromEntries(names.map(([n, base]) => {
      const values = Array.from({ length: kfold }, (_, i) => r4(base + ((i % 3) - 1) * 0.03));
      const mean = values.reduce((a, b) => a + b, 0) / kfold;
      const std = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / kfold);
      return [n, { mean: r4(mean), std: r4(std), values }];
    })),
  });
  const full = kfold ? { train: 80, validation: 0, test: 20 } : { train: 60, validation: 20, test: 20 };
  // 模擬資料的 glucose 有 5 位缺值（訓練 3、驗證 1、測試 1；K 折時訓練 4、測試 1）
  const gaps = (run.config.tabular?.features ?? []).includes('glucose')
    ? (kfold ? { train: 4, validation: 0, test: 1 } : { train: 3, validation: 1, test: 1 })
    : { train: 0, validation: 0, test: 0 };
  const impute = run.config.tabular?.missing === 'impute';
  const splitNames = ['train', 'validation', 'test'] as const;
  const rows = impute ? full : Object.fromEntries(splitNames.map((k) => [k, full[k] - gaps[k]])) as typeof full;
  const data = {
    missing: impute ? 'impute' : 'drop', total: 100, used: rows,
    left_out: Object.fromEntries(splitNames.map((k) => [k, { missing_target: 0, missing_feature: impute ? 0 : gaps[k] }])),
    filled: Object.fromEntries(splitNames.map((k) => [k, impute ? gaps[k] : 0])),
    missing_columns: gaps.train + gaps.test ? { glucose: 5 } : {},
  };
  switch (kind) {
    case 'image_classification':
      // 二分類補敏感度、特異度、AUC 與 ROC（第二期指標）
      return (run.config.image?.labels ?? ['A', 'B']).length === 2
        ? { samples, training_samples: 12, validation: { accuracy: score }, test: { accuracy: score, sensitivity: 0.8, specificity: 0.7, auc: r4(Math.min(0.99, score + 0.05)),
              roc: { positive: (run.config.image?.labels ?? ['A', 'B'])[1], fpr: [0, 0.2, 0.5, 1], tpr: [0, 0.6, 0.85, 1] } } }

        : { samples, training_samples: 12, validation: { accuracy: score }, test: { accuracy: score } };
    case 'image_segmentation':
      return { samples, training_samples: 12, test: { pixel_accuracy: score, dice: r4(score - 0.1) } };
    case 'image_detection':
      return { samples, training_samples: 12, test: { mean_iou: r4(score - 0.2) } };
    case 'tabular_classification': {
      const test = { accuracy: score, f1_macro: r4(score - 0.05), auc: r4(Math.min(0.99, score + 0.05)), sensitivity: 0.7, specificity: 0.75, baseline_accuracy: 0.55 };
      const train = { ...test, accuracy: r4(Math.min(1, score + 0.05)) };
      return {
        rows, data, train, ...(kfold ? {} : { validation: test }), test,
        labels: { majority: '0', positive: '1', majority_train: { count: Math.round(rows.train * 0.6), rows: rows.train } },
        ...(kfold ? { cv: cv([['accuracy', score], ['f1_macro', score - 0.05], ['auc', Math.min(0.96, score + 0.05)], ['sensitivity', 0.72], ['specificity', 0.8], ['baseline_accuracy', 0.6]]) } : {}),
      };
    }
    default: {
      const test = { r2: r4(score - 0.3), mae: 9.8, rmse: 12.5, baseline_rmse: 16.2 };
      return { rows, data, test, ...(kfold ? { cv: cv([['r2', score - 0.3], ['mae', 9.8], ['rmse', 12.5]]) } : {}) };
    }
  }
}

/** 模擬的 charts.json：形狀照 tabularkit.charts()；只有結構式且非快速測試的訓練才有。 */
export function chartsFor(run: TrainingRun): Charts | null {
  if (run.kind.startsWith('image_') || run.executor === 'fake' || run.status !== 'succeeded') return null;
  const features = run.config.tabular?.features ?? [];
  const importance = {
    method: 'permutation', metric: run.kind === 'tabular_classification' ? 'accuracy' : 'r2', repeats: 5,
    items: features.map((feature, i) => ({ feature, mean: r4(0.12 / (i + 1)), std: r4(0.01 / (i + 1)) })),
  };
  const classify = run.kind === 'tabular_classification';
  // SHAP 與學習曲線：形狀照 tabularml.shap_chart()、learning_curve()
  const shap = {
    method: 'tree' as const, output: classify ? 'probability' as const : 'value' as const, subset: 'test' as const, rows: 20,
    requested: 20, partial: false, seconds: 0.1, class: classify ? '1' : null, multiclass: false,
    items: features.map((feature, i) => ({
      feature, mean_abs: r4(0.2 / (i + 1)),
      points: Array.from({ length: 20 }, (_, k): [number, number] => [r4(((k % 7) - 3) * 0.05 / (i + 1)), r4((k % 7) / 6)]),
    })),
  };
  const learning_curve = {
    metric: classify ? 'auc' as const : 'r2' as const, method: 'holdout' as const, folds: 1, reading: 'more_data' as const,
    points: [12, 24, 36, 48, 60].map((size, k) => ({ size, train: r4(0.98 - k * 0.01), train_std: 0, validation: r4(0.62 + k * 0.05), validation_std: 0 })),
  };
  const base = { version: 1, kind: run.kind, subset: 'test' as const, rows: 20, feature_importance: importance, shap, learning_curve };
  if (classify) {
    return {
      ...base, regression: null,
      // 與 metricsFor 的測試集敏感度 0.7（7/10）、特異度 0.75（6/8）一致，畫面才會顯示「7 / 10」這類計數
      confusion_matrix: { labels: ['0', '1'], matrix: [[6, 2], [3, 7]] },
      roc: { positive: '1', auc: (run.metrics.test as { auc: number }).auc,
        points: [[0, 0], [0, 0.4], [0.1, 0.55], [0.2, 0.7], [0.35, 0.85], [0.6, 0.95], [1, 1]] },
    };
  }
  const points: [number, number][] = Array.from({ length: 20 }, (_, i) => [110 + i * 3, r4(112 + i * 2.7 + ((i * 7) % 5) - 2)]);
  return {
    ...base, confusion_matrix: null, roc: null,
    regression: {
      points, total: 20, sampled: false,
      residuals: [{ start: -6, end: -3, count: 3 }, { start: -3, end: 0, count: 7 }, { start: 0, end: 3, count: 7 }, { start: 3, end: 6, count: 3 }],
    },
  };
}

/** 瀏覽器裡每個狀態至少停留 stepMs，畫面上看得到等待中與執行中；單元測試設為 0，只看查詢次數。 */
export const trainingMockOptions = { stepMs: 1200 };

const vramNeed = (run: StoredRun) => run.vramNeed ?? 0;

/** 查詢時往前推一步：等待中 → 執行中 → 完成（或失敗）。 */
function advance(run: StoredRun) {
  if (!['queued', 'running'].includes(run.status)) return;
  if (Date.now() - run.changedMs < trainingMockOptions.stepMs) return;
  run.ticks += 1;
  if (run.ticks === 1) return; // 第一次查詢仍在排隊，畫面上看得到「等待中」
  run.changedMs = Date.now();
  if (run.ticks === 2) {
    run.status = 'running';
    run.started_at = isoNow();
    return;
  }
  run.finished_at = isoNow();
  if (run.gpu && run.gpu.vram_mib < vramNeed(run)) {
    const g = run.gpu;
    g.peak_vram_mib = g.vram_mib;
    g.suggested_vram_mib = suggestedVram(g.peak_vram_mib, g.vram_mib);
    const gb = (m: number) => `${(m / 1024).toFixed(1)} GB`;
    run.status = 'failed';
    run.message = `GPU 記憶體不足：實際用到 ${gb(g.peak_vram_mib)}，已達每張宣告的 ${gb(g.vram_mib)}（模擬）\n---\nVRAM_OOM\ntensorflow.python.framework.errors_impl.ResourceExhaustedError: OOM when allocating tensor（模擬）`;
    return;
  }
  if (run.gpu) run.gpu.peak_vram_mib = Math.min(run.gpu.vram_mib, Math.max(1024, vramNeed(run) || Math.round(run.gpu.vram_mib * 0.7)));
  if (run.fail) {
    run.status = 'failed';
    run.message = '訓練集不足，驗證集沒有任何資料（模擬）\n---\n訓練程式以 1 結束：\nTraceback (most recent call last):\n  File "/work/template/runtime.py", line 131, in main\nValueError: 訓練集不足，驗證集沒有任何資料（模擬）';
    return;
  }
  const s = state();
  const fmt = FORMAT(run.kind);
  run.status = 'succeeded';
  run.metrics = metricsFor(run);
  run.test_count = typeof (run.metrics.rows as Record<string, number> | undefined)?.test === 'number' ? (run.metrics.rows as Record<string, number>).test
    : ((run.metrics.samples as Record<string, number> | undefined)?.test ?? null);
  const sha = (run.id * 2654435761).toString(16).padStart(8, '0').repeat(8).slice(0, 64);
  run.artifacts = { [`model.${fmt}`]: { sha256: sha, size: 20480 + run.id }, 'metrics.json': { sha256: 'a'.repeat(64), size: 120 } };
  if (chartsFor(run)) run.artifacts['charts.json'] = { sha256: 'c'.repeat(64), size: 2048 };
  const name = `${run.name}-run${run.id}`.slice(0, 128);
  const model: StoredModel = {
    id: 1000 + s.nextModel++, project_id: run.project_id, name, kind: run.kind, format: fmt, sha256: sha, filename: `${slug(name)}.${fmt}`,
    run_id: run.id,
    created_by: run.created_by, created_at: isoNow(),
    card: run.config.image
      ? { label_names: run.config.image.labels ?? ['A', 'B'], input: { resize: [...run.config.image.resize] }, metrics: run.metrics }
      : {
          target: run.config.tabular?.target, features: run.config.tabular?.features, metrics: run.metrics,
          missing: run.config.tabular?.missing ?? 'drop',
          ...(run.kind === 'tabular_classification' ? { classes: ['0', '1'] } : {}),
          // 推論時給原始欄位：One Hot Encoding 產生的 sex_F、smoker_never… 對回 sex、smoker
          inputs: [...new Set((run.config.tabular?.features ?? []).map((f) => f.replace(/^(sex|smoker)_.*$/, '$1')))].map((name) =>
            ['sex', 'smoker'].includes(name)
              ? { name, type: 'category' as const, values: name === 'sex' ? ['F', 'M'] : ['current', 'former', 'never'] }
              : { name, type: 'number' as const, min: 0, max: 200 }),
        },
  };
  s.models.push(model);
  run.model_id = model.id;
}

const runOut = ({ ticks: _t, fail: _f, changedMs: _c, vramNeed: _v, ...run }: StoredRun): TrainingRun => run;

function configError(fn: () => Response): Response {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ConfigError) return detail(422, err.message);
    throw err;
  }
}

function checkName(name: unknown): string | Response {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 128) return detail(422, '請輸入設定名稱（1 到 128 個字）');
  return name.trim();
}

function newRun(ctx: { user: { username: string }; project: { id: number } }, from: { setting_id: number | null; name: string; kind: TrainingKind;
  config: TrainingConfig; executor: string; parent_run_id: number | null }): StoredRun {
  const s = state();
  const id = s.nextRun++;
  const run: StoredRun = {
    id, project_id: ctx.project.id, setting_id: from.setting_id, name: from.name, kind: from.kind, executor: from.executor,
    status: 'queued', message: '', seed: from.config.seed, config: JSON.parse(JSON.stringify(from.config)) as TrainingConfig,
    dataset_version_id: id, job_id: 100 + id, parent_run_id: from.parent_run_id, metrics: {}, artifacts: {},
    created_by: ctx.user.username, created_at: isoNow(), started_at: null, finished_at: null, custom_source: false, model_id: null,
    ticks: 0, fail: from.name.includes('失敗'), changedMs: Date.now(),
    label_dataset: labelDatasetIdOf(from.config) ? { id: labelDatasetIdOf(from.config)!, name: `標註資料集 #${labelDatasetIdOf(from.config)}`, version: 1 } : null,
    test_count: null,
  };
  s.runs.push(run);
  return run;
}

/** 訓練的號碼牌（模擬）：GPU 訓練依送出先後編號 */
function nextTicket(): number {
  return state().runs.filter((r) => r.gpu).length + 1;
}

function findRun(projectId: number, id: unknown): StoredRun | Response {
  return state().runs.find((r) => r.id === Number(id) && r.project_id === projectId) ?? detail(404, `找不到訓練 ${String(id)}`);
}

function findModel(projectId: number, id: unknown): Model | Response {
  return projectModels(projectId).find((m) => m.id === Number(id)) ?? detail(404, `找不到模型 ${String(id)}`);
}

const DEPLOY_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** 授權帳號中不是專案成員或沒有 Prediction 權限的人（照 service.without_platform_access）。 */
function deploymentOut(row: Deployment): Deployment {
  const db = mockDb();
  const able = new Set(db.memberships.filter((m) => m.project_id === row.project_id && m.permissions.includes('prediction'))
    .map((m) => db.users.find((u) => u.id === m.user_id)?.username));
  const model = projectModels(row.project_id).find((m) => m.id === row.model_id);
  return { ...row, open_to_all: Boolean(row.open_to_all), model_name: model?.name ?? null, model_kind: model?.kind ?? null,
    cannot_use_in_platform: row.open_to_all ? [] : row.allowed_users.filter((u) => !able.has(u)) };
}

/** 線上推論（照 service.online_predict）：結構式依輸入算出可重現的預測，影像每個檔案一個結果。 */
function onlineAnswer(row: Deployment, model: Model, rows: Record<string, unknown>[] | null, files: File[]) {
  const seq = state().deployments.indexOf(row) + 1;
  const base = { inference_id: 9000 + seq, deployment: row.name, model_id: model.id };
  if (model.kind.startsWith('image_')) {
    const labels = model.card.label_names ?? ['A', 'B'];
    return { ...base, blocked: [], results: files.map((f, i) => {
      const p = r4(0.6 + ((f.name.length + i) % 4) / 10);
      return { name: f.name, label: labels[0], scores: Object.fromEntries(labels.map((l, j) => [l, j === 0 ? p : r4(1 - p)])) };
    }) };
  }
  const score = (r: Record<string, unknown>) => Object.values(r).reduce<number>((s, v) => s + (Number(v) || 0), 0);
  const classification = model.kind === 'tabular_classification';
  return {
    ...base,
    predictions: rows!.map((r) => (classification ? (score(r) % 2 >= 1 ? '1' : '0') : String(r4(score(r) / 2)))),
    notes: rows!.map(() => null),
    ...(classification ? { probabilities: rows!.map(() => 0.8), positive_label: '1', positive_probabilities: rows!.map((r) => (score(r) % 2 >= 1 ? 0.8 : 0.2)) } : {}),
  };
}

/** 線上推論寫一筆推論紀錄（mode online、deployment_id），回應的 inference_id 用紀錄編號（照 service._run_inference）。 */
function recordOnline<T extends { inference_id: number }>(row: Deployment, model: Model, username: string, answer: T): T {
  const count = 'predictions' in answer ? (answer.predictions as unknown[]).length : 'results' in answer ? (answer.results as unknown[]).length : 0;
  const id = storeOnline(row.project_id, model, username, row.id, count, JSON.stringify(answer));
  return { ...answer, inference_id: id };
}

/** 模型的顯示名稱（照 service.model_titles）：優先用授權給這位使用者的最新一次，否則用最新一次部署。 */
export function modelTitles(projectId: number, username: string): Map<number, string> {
  const newest = new Map<number, string>();
  const mine = new Map<number, string>();
  for (const d of [...state().deployments].sort((a, b) => a.id - b.id)) {
    if (d.project_id !== projectId || !d.title) continue;
    newest.set(d.model_id, d.title);
    if (allows(d, username)) mine.set(d.model_id, d.title);
  }
  return new Map([...newest, ...mine]);
}

/** 授權給這位使用者的模型（模型編號 → 部署者），照 service.shared_with。 */
export function sharedWith(projectId: number, username: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const d of state().deployments) {
    if (d.project_id === projectId && allows(d, username) && d.created_by !== username && !out.has(d.model_id)) out.set(d.model_id, d.created_by);
  }
  return out;
}

/** 照 service.allows：開放給所有帳號，或在授權帳號清單內。 */
const allows = (d: Deployment, username: string) => Boolean(d.open_to_all) || d.allowed_users.includes(username);

function users(value: unknown): string[] | Response {
  if (!Array.isArray(value) || !value.every((n) => typeof n === 'string' && n)) return detail(422, 'allowed_users 必須是帳號名稱的清單');
  const names = [...new Set(value as string[])].sort();
  const known = new Set(mockDb().users.map((u) => u.username));
  const missing = names.filter((n) => !known.has(n));
  return missing.length ? detail(422, `帳號不存在：${missing.join('、')}`) : names;
}

function file(body: BodyInit, filename: string, type: string, sha256?: string) {
  return new HttpResponse(body, {
    headers: {
      'Content-Type': type,
      'Content-Disposition': contentDisposition(filename),
      ...(sha256 ? { 'X-Content-SHA256': sha256 } : {}),
    },
  });
}

/** 與 platform/api/app/training/service.py copy_name 相同：「X（複本）」，已存在就「X（複本 2）」「X（複本 3）」… */
export function copySettingName(base: string, taken: Set<string>): string {
  for (let i = 1; ; i += 1) {
    const suffix = i === 1 ? '（複本）' : `（複本 ${i}）`;
    const name = base.slice(0, 128 - suffix.length) + suffix;
    if (!taken.has(name)) return name;
  }
}

// ---------------------------------------------------------------- handlers

export const trainingHandlers = [
  http.get(`${P}/training/catalogue`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    return ctx instanceof Response ? ctx : json(CATALOGUE);
  }),

  http.get(`${P}/training/settings`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    return json(state().settings.filter((x) => x.project_id === ctx.project.id).map((x) => ({ ...x, locked_stages: lockedStages(x.id) })));
  }),
  http.post(`${P}/training/settings`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const b = await jsonBody(request);
    const name = checkName(b.name);
    if (name instanceof Response) return name;
    return configError(() => {
      const config = normalise(b.config);
      const s = state();
      if (s.settings.some((x) => x.project_id === ctx.project.id && x.name === name)) return detail(409, `訓練設定「${name}」已存在`);
      const now = isoNow();
      const row: TrainingSetting = { id: s.nextSetting++, project_id: ctx.project.id, name, kind: config.kind, config,
        created_by: ctx.user.username, updated_by: ctx.user.username, created_at: now, updated_at: now };
      s.settings.push(row);
      return json(row, 201);
    });
  }),
  http.get(`${P}/training/settings/:sid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const row = state().settings.find((x) => x.id === Number(params.sid) && x.project_id === ctx.project.id);
    return row ? json(row) : detail(404, `找不到訓練設定 ${String(params.sid)}`);
  }),
  http.put(`${P}/training/settings/:sid`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const row = state().settings.find((x) => x.id === Number(params.sid) && x.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到訓練設定 ${String(params.sid)}`);
    const b = await jsonBody(request);
    const name = checkName(b.name);
    if (name instanceof Response) return name;
    return configError(() => {
      const config = normalise(b.config);
      if (state().settings.some((x) => x.project_id === ctx.project.id && x.name === name && x.id !== row.id)) {
        return detail(409, `訓練設定「${name}」已存在`);
      }
      const locked = lockedChange(row, config);
      if (locked) return locked;
      Object.assign(row, { name, kind: config.kind, config, updated_by: ctx.user.username, updated_at: isoNow() });
      return json(row);
    });
  }),
  http.post(`${P}/training/settings/:sid/copy`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const src = s.settings.find((x) => x.id === Number(params.sid) && x.project_id === ctx.project.id);
    if (!src) return detail(404, `找不到訓練設定 ${String(params.sid)}`);
    const taken = new Set(s.settings.filter((x) => x.project_id === ctx.project.id).map((x) => x.name));
    const name = copySettingName(src.name, taken);
    const now = isoNow();
    const row: TrainingSetting = { id: s.nextSetting++, project_id: ctx.project.id, name, kind: src.kind, config: structuredClone(src.config),
      created_by: ctx.user.username, updated_by: ctx.user.username, created_at: now, updated_at: now };
    s.settings.push(row);
    return json(row, 201);
  }),
  http.delete(`${P}/training/settings/:sid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const row = s.settings.find((x) => x.id === Number(params.sid) && x.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到訓練設定 ${String(params.sid)}`);
    s.settings = s.settings.filter((x) => x !== row);
    dropStages(row.id);
    for (const run of s.runs) if (run.setting_id === row.id) run.setting_id = null;
    return noContent();
  }),

  http.post(`${P}/training/settings/:sid/runs`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const setting = state().settings.find((x) => x.id === Number(params.sid) && x.project_id === ctx.project.id);
    if (!setting) return detail(404, `找不到訓練設定 ${String(params.sid)}`);
    const b = await jsonBody(request);
    const executor = typeof b.executor === 'string' ? b.executor : 'template';
    if (!CATALOGUE.executors.includes(executor)) return detail(422, `執行方式必須是：${CATALOGUE.executors.join('、')}`);
    // GPU 張數與 VRAM（docs/specs/gpu-ticket-vram.md 9.4、9.6）：超過區塊上限時 422，不建立訓練
    const rejected = gpuRequestRejection(ctx.project.gpu_group, b, setting.kind);
    if (rejected) return rejected;
    const run = newRun(ctx, { setting_id: setting.id, name: setting.name, kind: setting.kind, config: setting.config, executor, parent_run_id: null });
    run.gpu = trainingGpu(ctx.project.gpu_group, b, setting.kind, nextTicket());
    if (run.gpu && run.name.includes('記憶體不足')) run.vramNeed = Math.round(run.gpu.vram_mib * 1.1);
    const imported = lockedStages(setting.id);
    if (imported.length) run.imported_stages = imported;
    return json(runOut(run), 201);
  }),
  http.get(`${P}/training/runs`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const query = new URL(request.url).searchParams;
    const mine = query.get('mine') === 'true';
    const runs = state().runs.filter((r) => r.project_id === ctx.project.id && (!mine || r.created_by === ctx.user.username));
    if (!query.has('limit')) {
      runs.forEach(advance);
      return json(runs.map(runOut));
    }
    // 分頁（照 router.list_runs）：由新到舊，只推進這一頁的狀態
    const limit = Number(query.get('limit'));
    const offset = Number(query.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
      return detail(422, 'limit 必須是 1–200、offset 不可小於 0');
    }
    const items = [...runs].sort((a, b) => b.id - a.id).slice(offset, offset + limit);
    items.forEach(advance);
    return json({ items: items.map(runOut), total: runs.length, offset, limit });
  }),
  http.get(`${P}/training/runs/:rid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    advance(run);
    return json(runOut(run));
  }),
  http.post(`${P}/training/runs/:rid/cancel`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    if (!['queued', 'running', 'held'].includes(run.status)) return detail(409, `訓練 ${run.id} 已結束（${run.status}），無法取消`);
    Object.assign(run, { status: 'cancelled' as RunStatus, finished_at: isoNow(), message: `由 ${ctx.user.username} 取消` });
    return json(runOut(run));
  }),
  // 刪除訓練紀錄（照 service.delete_run）：結束的才可刪；產生的模型部署中 409；模型一併刪除
  http.delete(`${P}/training/runs/:rid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    const ACTIVE: Record<string, string> = { queued: '等待中', running: '執行中', held: '已暫存' };
    if (ACTIVE[run.status]) return detail(409, `訓練 #${run.id} ${ACTIVE[run.status]}，請先按「取消」停止這次訓練再刪除`);
    const s = state();
    const model = s.models.find((m) => m.run_id === run.id && m.project_id === ctx.project.id);
    if (model) {
      const deps = s.deployments.filter((d) => d.model_id === model.id);
      if (deps.length) return detail(409, `訓練 #${run.id} 產生的模型「${model.name}」部署中（${deps.map((d) => d.name).join('、')}），請先到「模型部署」停止部署再刪除`);
      s.models = s.models.filter((m) => m !== model);
    }
    s.runs = s.runs.filter((r) => r !== run);
    return noContent();
  }),
  // 暫存與恢復排隊（照 service.hold_run／resume_run）：只限送出的人或 Admin；已開始訓練的不能暫存
  http.post(`${P}/training/runs/:rid/hold`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    if (run.created_by !== ctx.user.username && ctx.user.account_type !== 'admin') {
      return detail(403, `只有送出工作 ${run.job_id} 的使用者（${run.created_by}）或 Admin 可以暫存或恢復排隊`);
    }
    if (run.status === 'running') return detail(409, `訓練 ${run.id} 已開始訓練，無法暫存（訓練中無法中途保存進度，只能取消）`);
    if (run.status !== 'queued') return detail(409, `訓練 ${run.id} 已結束（${run.status}）`);
    run.status = 'held';
    return json(runOut(run));
  }),
  http.post(`${P}/training/runs/:rid/resume`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    if (run.created_by !== ctx.user.username && ctx.user.account_type !== 'admin') {
      return detail(403, `只有送出工作 ${run.job_id} 的使用者（${run.created_by}）或 Admin 可以暫存或恢復排隊`);
    }
    if (run.status !== 'held') return detail(409, `工作 ${run.job_id} 不是暫存狀態（${run.status}），無法恢復排隊`);
    Object.assign(run, { status: 'queued' as RunStatus, ticks: 0, changedMs: Date.now() });
    return json(runOut(run));
  }),
  http.post(`${P}/training/runs/:rid/save-setting`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    const b = await jsonBody(request);
    const name = checkName(b.name);
    if (name instanceof Response) return name;
    return configError(() => {
      const { executor: _e, ...rest } = run.config as TrainingConfig & { executor?: string };
      const config = normalise(rest);
      const s = state();
      if (s.settings.some((x) => x.project_id === ctx.project.id && x.name === name)) return detail(409, `訓練設定「${name}」已存在`);
      const now = isoNow();
      const row: TrainingSetting = { id: s.nextSetting++, project_id: ctx.project.id, name, kind: config.kind, config,
        created_by: ctx.user.username, updated_by: ctx.user.username, created_at: now, updated_at: now };
      s.settings.push(row);
      return json(row, 201);
    });
  }),
  http.post(`${P}/training/runs/:rid/rerun`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    // 重跑可帶 gpu_count、vram_mib（「用建議值重新送出」）；沒帶就沿用上一次的需求
    const b = await jsonBody(request);
    const want = { gpu_count: b.gpu_count ?? run.gpu?.gpu_count, vram_mib: b.vram_mib };
    const rejected = gpuRequestRejection(ctx.project.gpu_group, { ...want, vram_mib: want.vram_mib ?? run.gpu?.vram_mib }, run.kind);
    if (rejected) return rejected;
    const clone = newRun(ctx, { setting_id: run.setting_id, name: run.name, kind: run.kind, config: run.config, executor: run.executor, parent_run_id: run.id });
    clone.dataset_version_id = run.dataset_version_id;
    const gpu = trainingGpu(ctx.project.gpu_group, want, run.kind, nextTicket());
    if (gpu && b.vram_mib === undefined && run.gpu) Object.assign(gpu, { vram_mib: run.gpu.vram_mib, vram_source: run.gpu.vram_source, vram_source_label: run.gpu.vram_source_label });
    clone.gpu = gpu;
    clone.vramNeed = run.vramNeed;
    return json(runOut(clone), 201);
  }),
  http.get(`${P}/training/runs/:rid/log`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    const log = run.status === 'queued' ? '' : [
      `[runner] 下載資料包：資料版本 ${run.dataset_version_id}`,
      `[template] ${KIND_NAMES[run.kind]}，隨機種子 ${run.seed}`,
      ...(run.status === 'running' ? ['[template] 訓練中…'] : []),
      ...(run.status === 'succeeded' ? [`[template] 完成，輸出 model.${FORMAT(run.kind)}`] : []),
      ...(run.status === 'failed' ? [`[template] ${run.message}`] : []),
    ].join('\n');
    return json({ run_id: run.id, status: run.status, log });
  }),
  http.get(`${P}/training/runs/:rid/charts`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    // 影像訓練以病例／研究為單位切分：模擬資料每張影像各是一個研究
    const samples = run.metrics.samples as Record<'train' | 'validation' | 'test', number> | undefined;
    const groups = run.status === 'succeeded' && run.kind.startsWith('image_') && samples ? { train: samples.train ?? 0, validation: samples.validation ?? 0, test: samples.test ?? 0 } : null;
    return json({ run_id: run.id, kind: run.kind, charts: chartsFor(run), split_groups: groups });
  }),
  http.get(`${P}/training/runs/:rid/report`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    if (run.status === 'queued' || run.status === 'running' || run.status === 'held') return detail(409, `訓練 ${run.id} 尚未完成，完成後才能下載報表`);
    if (run.status !== 'succeeded') return detail(409, `訓練 ${run.id} 沒有成功完成（${run.status}），沒有可下載的報表`);
    const html = `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>訓練報表：${run.name}（訓練 #${run.id}）</title>` +
      `<h1>訓練報表：${run.name}（訓練 #${run.id}）</h1><pre>${JSON.stringify(run.metrics, null, 2)}</pre></html>`;
    return file(html, `training-run-${run.id}-report.html`, 'text/html; charset=utf-8');
  }),
  http.get(`${P}/training/runs/:rid/source`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'coding');
    if (ctx instanceof Response) return ctx;
    const run = findRun(ctx.project.id, params.rid);
    if (run instanceof Response) return run;
    const text = `PK\u0003\u0004 模擬的原始程式碼 zip：${run.kind}.py、runtime.py、config.json\n${JSON.stringify(run.config)}`;
    return file(text, `training-run-${run.id}-source.zip`, 'application/zip');
  }),

  http.get(`${P}/models/:mid/download`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const model = findModel(ctx.project.id, params.mid);
    if (model instanceof Response) return model;
    return file(`模擬的 ${model.format.toUpperCase()} 模型檔 ${model.name}`, model.filename, 'application/octet-stream', model.sha256);
  }),

  http.get(`${P}/deployments`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    return json(state().deployments.filter((d) => d.project_id === ctx.project.id).map(deploymentOut));
  }),
  http.post(`${P}/deployments`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const b = await jsonBody(request);
    const model = findModel(ctx.project.id, b.model_id);
    if (model instanceof Response) return model;
    const s = state();
    let name = b.name as unknown;
    if (name === undefined || name === null || name === '') {
      const base = `model-${model.id}`;
      name = base;
      for (let n = 2; s.deployments.some((d) => d.name === name); n++) name = `${base}-${n}`;
    }
    if (typeof name !== 'string' || !DEPLOY_NAME.test(name)) {
      return detail(422, '部署名稱只能用小寫英數字與連字號，開頭結尾必須是英數字，最多 63 字');
    }
    if (b.title !== undefined && b.title !== null && (typeof b.title !== 'string' || b.title.trim().length > 128)) return detail(422, '顯示名稱最多 128 字');
    const allowed = users(b.allowed_users ?? []);
    if (allowed instanceof Response) return allowed;
    if (b.open_to_all !== undefined && typeof b.open_to_all !== 'boolean') return detail(422, 'open_to_all 必須是 true 或 false');
    if (s.deployments.some((d) => d.name === name)) return detail(409, `部署名稱「${name}」已被使用`);
    const row: Deployment = { id: s.nextDeployment++, project_id: ctx.project.id, model_id: model.id, name, allowed_users: allowed,
      open_to_all: b.open_to_all === true,
      title: (typeof b.title === 'string' && b.title.trim()) || model.name,
      endpoint: `/api/inference/${name}/predict`, created_by: ctx.user.username, created_at: isoNow() };
    s.deployments.push(row);
    return json(deploymentOut(row), 201);
  }),
  http.put(`${P}/deployments/:did/access`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const row = state().deployments.find((d) => d.id === Number(params.did) && d.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到部署 ${String(params.did)}`);
    if (row.stage_lock) return detail(409, '這個部署由匯入的 deploy.json 控制，可呼叫的帳號不能在這裡修改；請到建模管理該訓練設定的「各階段處理程式碼」修改部署階段，或改回用介面設定');
    const b = await jsonBody(request);
    const allowed = users(b.allowed_users);
    if (allowed instanceof Response) return allowed;
    if (b.open_to_all !== undefined && b.open_to_all !== null && typeof b.open_to_all !== 'boolean') return detail(422, 'open_to_all 必須是 true 或 false');
    row.allowed_users = allowed;
    if (typeof b.open_to_all === 'boolean') row.open_to_all = b.open_to_all;
    return json(deploymentOut(row));
  }),
  http.delete(`${P}/deployments/:did`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const row = s.deployments.find((d) => d.id === Number(params.did) && d.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到部署 ${String(params.did)}`);
    s.deployments = s.deployments.filter((d) => d !== row);
    dropDeploymentLocks(row.id);
    return noContent();
  }),

  // 線上推論（照 router.online_predict）：只有授權帳號可以呼叫；部署不存在與未授權都回 403
  http.get(`${API}/inference/grpc/proto`, ({ request }) => {
    const user = authUser(request);
    if (user instanceof Response) return user;
    return file('syntax = "proto3";\npackage aiplatform.inference.v1;\nservice Inference {\n  rpc Predict(PredictRequest) returns (PredictResponse);\n}\n',
      'inference.proto', 'text/plain; charset=utf-8');
  }),
  http.post(`${API}/inference/:name/predict`, async ({ request, params }) => {
    const user = authUser(request);
    if (user instanceof Response) return user;
    const row = state().deployments.find((d) => d.name === params.name);
    if (!row || !allows(row, user.username)) return detail(403, '你沒有呼叫這個推論服務的授權');
    const model = projectModels(row.project_id).find((m) => m.id === row.model_id)!;
    if ((request.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
      const files = (await request.formData()).getAll('files').filter((f): f is File => typeof f !== 'string');
      if (!files.length || !model.kind.startsWith('image_')) return detail(422, '請上傳至少一個影像檔');
      return json(recordOnline(row, model, user.username, onlineAnswer(row, model, null, files)));
    }
    const rows = (await jsonBody(request)).rows;
    if (!Array.isArray(rows) || !rows.length || !rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
      return detail(422, 'rows 必須是非空的物件清單，每個物件是一筆資料（欄位名稱 → 值）');
    }
    if (model.kind.startsWith('image_')) return detail(422, '請上傳至少一個影像檔');
    return json(recordOnline(row, model, user.username, onlineAnswer(row, model, rows as Record<string, unknown>[], [])));
  }),

  // 授權對象的帳號查詢（照 routers/user_lookup.py）：training 或 coding 權限；帳號開頭比對、成員在前
  http.get(`${P}/user-lookup`, ({ request, params }) => {
    let ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response && ctx.status === 403) ctx = requireProject(request, params.pid, 'coding');
    if (ctx instanceof Response) {
      return ctx.status === 403 ? json({ detail: { code: 'forbidden', permission: 'training', message: '你沒有 training或coding 權限' } }, 403) : ctx;
    }
    const query = new URL(request.url).searchParams;
    const q = (query.get('q') ?? '').trim().toLowerCase();
    const limit = Number(query.get('limit') ?? 10);
    if (!q || q.length > 64 || !(limit >= 1 && limit <= 20)) return detail(422, 'q 必須是 1–64 字、limit 必須是 1–20');
    const db = mockDb();
    const members = new Set(db.memberships.filter((m) => m.project_id === ctx.project.id).map((m) => m.user_id));
    const found = db.users.filter((u) => u.username.toLowerCase().startsWith(q))
      .map((u) => ({ username: u.username, member: members.has(u.id) }))
      .sort((a, b) => Number(b.member) - Number(a.member) || a.username.localeCompare(b.username));
    return json(found.slice(0, limit));
  }),
];
