// 自動影像標注被服務拒絕時的白話說明（API 端 platform/api/app/labeling/rejections.py 產生的多行文字）：
//   這份資料格式不允許：…／原因：…／建議做法：…／技術代碼：…
// 單張送出的錯誤與批次每張結果的「說明」都用這裡顯示；技術代碼放最後、字較小。
// 另外提供批次送出前的檢查：選到的序列切面太少或不是 CT 時先提醒（不擋送出）。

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

/** 送出前檢查：切面數少於 MIN_SLICES 或 Modality 不是 CT 的序列，各回一句提醒。 */
export function seriesWarnings(list: SeriesCheck[]): string[] {
  const out: string[] = [];
  for (const s of list) {
    const problems: string[] = [];
    const modality = s.modality.trim().toUpperCase();
    if (modality && modality !== 'CT') problems.push(`不是 CT（${modality}）`);
    if (s.images < MIN_SLICES) problems.push(`只有 ${s.images} 張切面（至少要 ${MIN_SLICES} 張）`);
    if (problems.length) out.push(`${s.name}：${problems.join('、')}`);
  }
  return out;
}
