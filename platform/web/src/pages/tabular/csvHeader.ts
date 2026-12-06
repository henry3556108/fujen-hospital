// CSV 多檔上傳：在瀏覽器只讀每個檔的第一列（欄名）來分組，不必先上傳。
// 編碼判斷與後端相同：先 UTF-8（可有 BOM），失敗再 Big5（Excel 繁體中文「另存 CSV」的預設）。

const HEAD_BYTES = 64 * 1024;

/** 解析一列 CSV（處理雙引號）；只用在標題列。 */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cell);
      cell = '';
    } else cell += ch;
  }
  out.push(cell);
  return out;
}

/** 位元組中第一個不在引號內的換行位置（UTF-8 與 Big5 的多位元組字元都不會出現 0x22、0x0A）。 */
function headerEnd(bytes: Uint8Array): number {
  let quoted = false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x22) quoted = !quoted;
    else if (bytes[i] === 0x0a && !quoted) return i;
  }
  return bytes.length;
}

export function decodeHeader(bytes: Uint8Array): { columns: string[]; encoding: 'utf-8' | 'big5' } {
  let start = 0;
  // 開頭有空白列時跳過（與後端 read_rows 略過空白列一致）
  for (;;) {
    const end = headerEnd(bytes.subarray(start));
    const chunk = bytes.subarray(start, start + end);
    const text = new TextDecoder('ascii').decode(chunk).replace(/^﻿|^ï»¿/, '');
    if (text.replace(/[,\s"]/g, '') !== '' || start + end >= bytes.length) {
      let encoding: 'utf-8' | 'big5' = 'utf-8';
      let line: string;
      try {
        line = new TextDecoder('utf-8', { fatal: true }).decode(chunk);
      } catch {
        line = new TextDecoder('big5').decode(chunk);
        encoding = 'big5';
      }
      line = line.replace(/^﻿/, '').replace(/\r$/, '');
      return { columns: parseCsvLine(line).map((c) => c.trim()), encoding };
    }
    start += end + 1;
  }
}

export interface HeaderInfo {
  columns: string[];
  encoding: 'utf-8' | 'big5' | '';
  error?: string;
}

export async function readHeader(file: File): Promise<HeaderInfo> {
  try {
    const bytes = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
    const { columns, encoding } = decodeHeader(bytes);
    if (columns.length === 0 || columns.every((c) => c === '')) return { columns: [], encoding: '', error: '檔案是空的，沒有欄名' };
    return { columns, encoding };
  } catch {
    return { columns: [], encoding: '', error: '讀不到這個檔案' };
  }
}

export interface FileGroup {
  /** 檔案序號（依選擇順序） */
  files: number[];
  /** 欄名（第一個檔的順序）；讀不到欄名時為空 */
  columns: string[];
  error?: string;
  /** 欄位接近但不同的其他組（只提示，不自動合併） */
  similar: { group: number; missing: string[]; extra: string[] }[];
}

/** 依欄名（不分順序）分組；與後端 batch.group_files 規則相同。 */
export function groupByHeader(headers: HeaderInfo[]): FileGroup[] {
  const groups: FileGroup[] = [];
  const byKey = new Map<string, FileGroup>();
  headers.forEach((h, index) => {
    if (h.error || h.columns.length === 0 || new Set(h.columns).size !== h.columns.length) {
      groups.push({ files: [index], columns: h.columns, error: h.error, similar: [] });
      return;
    }
    const key = [...h.columns].sort().join('\u0000');
    let g = byKey.get(key);
    if (!g) {
      g = { files: [], columns: h.columns, similar: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.files.push(index);
  });
  groups.forEach((g, i) => {
    if (!g.columns.length || g.error) return;
    const mine = new Set(g.columns);
    groups.forEach((o, j) => {
      if (i === j || !o.columns.length || o.error) return;
      const theirs = new Set(o.columns);
      const missing = [...theirs].filter((c) => !mine.has(c)).sort();
      const extra = [...mine].filter((c) => !theirs.has(c)).sort();
      const common = [...mine].filter((c) => theirs.has(c)).length;
      const diff = missing.length + extra.length;
      if (diff > 0 && diff <= 2 && common * 2 >= Math.max(mine.size, theirs.size)) g.similar.push({ group: j, missing, extra });
    });
  });
  return groups;
}

/** 合併組的預設資料集名稱：檔名（去副檔名）的共同前綴，太短就用第一個檔名。 */
export function defaultGroupName(names: string[]): string {
  const bare = names.map((n) => n.replace(/\.csv$/i, ''));
  if (bare.length === 1) return bare[0];
  let prefix = bare[0];
  for (const n of bare.slice(1)) {
    let k = 0;
    while (k < prefix.length && k < n.length && prefix[k] === n[k]) k++;
    prefix = prefix.slice(0, k);
  }
  // 不要切在數字或英文字的中間（例：2026-01、2026-02 → 「2026」而不是「2026-0」）
  const word = /[0-9A-Za-z]/;
  if (prefix && word.test(prefix[prefix.length - 1]) && bare.some((n) => n.length > prefix.length && word.test(n[prefix.length]))) {
    prefix = prefix.replace(/[0-9A-Za-z]+$/, '');
  }
  prefix = prefix.replace(/[\s_\-－—–（(]+$/, '');
  return prefix.length >= 2 ? `${prefix}（合併 ${names.length} 個檔案）` : `${bare[0]} 等 ${names.length} 個檔案`;
}

/** 同一個檔名再選一次＝換成新的那個；其他累加。 */
export function addFiles(current: File[], added: File[]): File[] {
  const out = [...current];
  for (const f of added) {
    const i = out.findIndex((x) => x.name === f.name);
    if (i >= 0) out[i] = f;
    else out.push(f);
  }
  return out;
}
