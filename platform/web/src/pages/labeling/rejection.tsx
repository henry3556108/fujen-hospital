// 自動影像標注被服務拒絕時的白話說明（API 端 platform/api/app/labeling/rejections.py 產生的多行文字）：
//   這份資料格式不允許：…／原因：…／建議做法：…／技術代碼：…
// 單張送出的錯誤與批次每張結果的「說明」都用這裡顯示；技術代碼放最後、字較小。
// 另外提供送出前的檢查：3D 模型不收切面太少或類型不符的序列（單張送出時擋下、批次送出時排除並列出原因）。
import type { ModelRequirements } from './types';

export const HEAD = '這份資料格式不允許：';
const WHY = '原因：';
const TODO = '建議做法：';
const TECH = '技術代碼：';

/** 3D CT 模型需要的最少切面數（轉接服務 MIN_SLICES 的預設值） */
export const MIN_SLICES = 8;

export interface Rejection {
  what: string;
  why: string;
  todo: string;
  tech: string;
}

/** 拆開服務拒絕的說明；不是這種格式（例如服務離線、其他錯誤）回 null，照原文字顯示。 */
export function parseRejection(text: string | null | undefined): Rejection | null {
  if (!text || !text.startsWith(HEAD)) return null;
  const out: Rejection = { what: '', why: '', todo: '', tech: '' };
  for (const line of text.split('\n')) {
    if (line.startsWith(HEAD)) out.what = line.slice(HEAD.length);
    else if (line.startsWith(WHY)) out.why = line.slice(WHY.length);
    else if (line.startsWith(TODO)) out.todo = line.slice(TODO.length);
    else if (line.startsWith(TECH)) out.tech = line.slice(TECH.length);
  }
  return out;
}

/** 技術代碼（例如 too_few_slices），用來把批次中同一種原因合併 */
export function rejectionCode(r: Rejection): string {
  return r.tech.split('（')[0] || r.what;
}

/**
 * 顯示服務拒絕的說明。compact（批次表格的每一列）：只顯示不允許什麼，原因與建議做法收在「為什麼？怎麼辦？」裡。
 * 不是拒絕說明的文字照原樣顯示。
 */
export function RejectionText({ text, compact = false }: { text: string; compact?: boolean }) {
  const r = parseRejection(text);
  if (!r) return <>{text}</>;
  const details = (
    <>
      {r.why ? (
        <span className="lb-reject__line">
          <strong>為什麼：</strong>
          {r.why}
        </span>
      ) : null}
      {r.todo ? (
        <span className="lb-reject__line">
          <strong>怎麼辦：</strong>
          {r.todo}
        </span>
      ) : null}
      {r.tech ? <span className="lb-reject__line lb-reject__tech">技術代碼：{r.tech}</span> : null}
    </>
  );
  return (
    <span className="lb-reject">
      <span className="lb-reject__line lb-reject__what">
        {HEAD}
        {r.what}
      </span>
      {compact ? (
        <details className="lb-reject__more">
          <summary>為什麼？怎麼辦？</summary>
          {details}
        </details>
      ) : (
        details
      )}
    </span>
  );
}

/** 批次中被拒絕的影像依原因合併：[說明全文, 張數]，依第一次出現的順序。 */
export function groupRejections(reasons: string[]): { text: string; count: number }[] {
  const groups = new Map<string, { text: string; count: number }>();
  for (const text of reasons) {
    const r = parseRejection(text);
    if (!r) continue;
    const key = rejectionCode(r);
    const g = groups.get(key);
    if (g) g.count += 1;
    else groups.set(key, { text, count: 1 });
  }
  return [...groups.values()];
}

export interface SeriesCheck {
  name: string;
  modality: string;
  images: number;
}

/** 目前轉接服務的 3D CT 模型（API 沒帶 requirements 的舊資料、輔助函式的預設值） */
export const VOLUME_CT: ModelRequirements = { volume: true, min_slices: MIN_SLICES, modalities: ['CT'] };

export interface SeriesProblem {
  code: 'not_ct' | 'too_few_slices';
  /** 一句話（清單用），例如「不是 CT（CR）、只有 1 張切面（至少要 8 張）」 */
  short: string;
  /** 多行說明（RejectionText 顯示：不允許什麼／為什麼／怎麼辦／技術代碼），與 API 送出前檢查的說明同一套格式 */
  text: string;
}

/**
 * 送出前檢查（與 API labeling/service.series_eligibility 相同規則）：3D 模型不收單張、切面不足或類型不符的序列。
 * 2D 模型（requirements.volume=false 或沒有 requirements）一律可以送。
 */
export function seriesProblem(req: ModelRequirements | undefined, s: { modality: string; images: number }): SeriesProblem | null {
  if (!req?.volume) return null;
  const modality = s.modality.trim().toUpperCase();
  // API 一律帶 modalities：沒宣告時預設 ['CT']；明確的空陣列＝不限制影像類型（轉接服務 AUTOLABEL_MODALITIES 留空）
  const mods = req.modalities ?? ['CT'];
  const kinds = mods.join('／');
  const problems: string[] = [];
  const wrongType = Boolean(modality) && mods.length > 0 && !mods.includes(modality);
  if (wrongType) problems.push(`不是 ${kinds}（${modality}）`);
  if (s.images < req.min_slices) problems.push(`只有 ${s.images} 張切面（至少要 ${req.min_slices} 張）`);
  if (!problems.length) return null;
  const code = wrongType ? 'not_ct' : 'too_few_slices';
  const lines =
    code === 'not_ct'
      ? [
          `${HEAD}影像類型是 ${modality}，不是 ${kinds}`,
          `${WHY}目前的自動影像標注模型是 3D ${kinds} 模型，只用 ${kinds} 影像訓練；其他儀器的影像亮度意義不同，結果不可信`,
          `${TODO}請改選同一檢查中的 ${kinds} 序列；X 光、病理切片等其他類型的影像請改用人工標註`,
        ]
      : [
          `${HEAD}序列只有 ${s.images} 張影像，組不成 3D 立體影像（單張影像、X 光、病理切片、只有幾張的定位片都屬於這種）`,
          `${WHY}目前的自動影像標注模型是 3D 模型，要把同一序列至少 ${req.min_slices} 張連續切面依位置疊成立體影像才能推論`,
          `${TODO}請改選切面數 ≥ ${req.min_slices} 張的${kinds ? ` ${kinds} ` : ''}序列（一般是數十到數百張的軸切面）；單張 2D 影像目前沒有適用的自動影像標注模型，請改用人工標註`,
        ];
  return { code, short: problems.join('、'), text: [...lines, `${TECH}${code}（平台送出前檢查）`].join('\n') };
}

/** 清單用：每個不適用的序列一句「名稱：問題」。req 預設為目前的 3D CT 模型。 */
export function seriesWarnings(list: SeriesCheck[], req: ModelRequirements = VOLUME_CT): string[] {
  return list.flatMap((s) => {
    const p = seriesProblem(req, s);
    return p ? [`${s.name}：${p.short}`] : [];
  });
}
