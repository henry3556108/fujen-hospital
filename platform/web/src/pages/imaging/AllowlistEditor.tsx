import { useState, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { FileInput } from '../../components/FileInput';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Badge, Icon, Toast, usePaged } from '../../components/ui';
import type { Allowlist, AllowlistImpact } from './types';
import '../admin/admin.css';

/** 文字框內容 → 清單：以換行、逗號或空白分隔，去掉重複 */
export function parseAccessions(text: string): string[] {
  return [...new Set(text.split(/[\s,，、;；]+/).map((x) => x.trim()).filter(Boolean))];
}

/** 上傳的 .csv / .txt → 清單：每行一個 Accession；.csv 取第一欄，第一行是欄名（含 accession）時略過 */
export function parseAccessionFile(name: string, text: string): string[] {
  if (!/\.csv$/i.test(name)) return parseAccessions(text);
  const lines = text.split(/\r?\n/).map((l) => l.split(',')[0].replace(/^"|"$/g, '').trim());
  if (lines.length && /accession/i.test(lines[0])) lines.shift();
  return parseAccessions(lines.join('\n'));
}

// 與後端相同的格式限制：最多 16 個字元，只能用英數字、句點、底線、連字號
const VALID = /^[A-Za-z0-9._-]{1,16}$/;
export const invalidAccessions = (list: string[]) => list.filter((a) => !VALID.test(a));

export interface AllowlistDiffRow {
  accession: string;
  before: boolean;
  after: boolean;
}

/** 儲存前差異：新清單依原順序，接著列出會被移除的；空清單代表不限制（所有影像都看得到） */
export function diffAllowlist(current: string[], next: string[]): { added: string[]; removed: string[]; rows: AllowlistDiffRow[] } {
  const cur = new Set(current);
  const nxt = new Set(next);
  const added = next.filter((a) => !cur.has(a));
  const removed = current.filter((a) => !nxt.has(a));
  const rows = [
    ...next.map((a) => ({ accession: a, before: current.length === 0 || cur.has(a), after: true })),
    ...removed.map((a) => ({ accession: a, before: true, after: next.length === 0 })),
  ];
  return { added, removed, rows };
}

/**
 * 目前清單（唯讀）：研究區與管理區共用。清單可能有上千筆：只列一頁（可搜尋、分頁），不整串印出。
 * hint：放在清單上方的說明（例如研究區「要修改請到管理區」）。
 */
export function AllowlistView({ items, hint }: { items: string[]; hint?: ReactNode }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = q ? items.filter((a) => a.toLowerCase().includes(q)) : items;
  const { rows, pager, setPage } = usePaged(shown, { label: 'Accession Number 清單分頁', pageSize: 100, pageSizeOptions: [100, 200, 500] });
  return (
    <section className="card" aria-labelledby="allowlist-current">
      <h3 id="allowlist-current">目前清單</h3>
      {hint}
      {items.length === 0 ? (
        <p>未設定清單：這個專案的影像不受限制。</p>
      ) : (
        <>
          <p>共 {items.length} 筆，只顯示清單內的影像。</p>
          {items.length > 20 && (
            <div className="field">
              <label htmlFor="allowlist-search">搜尋 Accession Number</label>
              <input
                id="allowlist-search"
                className="input"
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
              />
              {q && <span className="field__hint">符合 {shown.length} 筆</span>}
            </div>
          )}
          <ul aria-label="清單內的 Accession Number" className="col-picker mono">
            {rows.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
          {pager}
        </>
      )}
    </section>
  );
}

function StateBadge({ included, unlimited }: { included: boolean; unlimited?: boolean }) {
  if (unlimited) return <Badge tone="neutral">不限制</Badge>;
  return included ? <Badge tone="success">包含</Badge> : <Badge tone="error">不包含</Badge>;
}

function AllowlistForm({ projectId, initial, onSaved }: { projectId: number; initial: string[]; onSaved: (list: string[]) => void }) {
  const { api } = useSession();
  const [text, setText] = useState(initial.join('\n'));
  const [confirmed, setConfirmed] = useState(false);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [impact, setImpact] = useState<AllowlistImpact | null>(null);
  const parsed = parseAccessions(text);
  const bad = invalidAccessions(parsed);
  const { added, removed, rows } = diffAllowlist(initial, parsed);
  const changed = added.length > 0 || removed.length > 0;
  const { rows: previewRows, pager: previewPager, page: previewPage } = usePaged(rows, { label: '變更預覽分頁', pageSize: 20 });

  function update(next: string) {
    setText(next);
    setConfirmed(false); // 內容變了要重新確認
  }

  async function readFile(file: File | undefined) {
    setFileError(null);
    setFileNote(null);
    if (!file) return;
    if (!/\.(csv|txt)$/i.test(file.name)) {
      setFileError(`「${file.name}」不是 .csv 或 .txt 檔。`);
      return;
    }
    const content = await file.text();
    const list = parseAccessionFile(file.name, content);
    update(list.join('\n'));
    setFileNote(`已讀入「${file.name}」，共 ${list.length} 筆（重複的已去掉）。`);
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void readFile(e.dataTransfer.files?.[0]);
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const saved = await api.put<Allowlist>(`/api/projects/${projectId}/imaging/accession-allowlist`, {
        accession_numbers: parsed,
      });
      setText(saved.accession_numbers.join('\n'));
      setConfirmed(false);
      setImpact(null);
      onSaved(saved.accession_numbers);
    } catch (err) {
      setError(err);
      setImpact(null);
    } finally {
      setBusy(false);
    }
  }

  /** 先問後端這次修改會影響哪些既有影像；有影響就跳確認視窗，沒有就直接儲存 */
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!confirmed) return;
    if (bad.length) return void save(); // 格式錯誤：直接送出，讓後端回 422 的說明
    setBusy(true);
    setError(null);
    let found: AllowlistImpact;
    try {
      found = await api.post<AllowlistImpact>(`/api/projects/${projectId}/imaging/accession-allowlist/impact`, {
        accession_numbers: parsed,
      });
    } catch (err) {
      setError(err);
      setBusy(false);
      return;
    }
    setBusy(false);
    if (found.hidden.studies || found.blank.studies || found.released.accessions.length) setImpact(found);
    else await save();
  }

  return (
    <form aria-label="設定 Accession Number 清單" className="ui-card adm-allow" onSubmit={submit} noValidate>
      <div className="adm-allow__top">
        <div className="adm-allow__input">
          <h3 className="ui-card__title">上傳識別號或單號（Accession Number）清單</h3>
          <div
            className={`adm-drop ${dragging ? 'adm-drop--over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <Icon name="upload" />
            <label htmlFor="allowlist-file" className="adm-drop__label">
              選擇檔案或拖曳上傳
            </label>
            <FileInput id="allowlist-file" accept=".csv,.txt,text/csv,text/plain" onFiles={(files) => void readFile(files[0])} />
            <span className="field__hint">支援 .csv、.txt（每行一個 Accession）</span>
          </div>
          {fileNote && <p className="field__hint">{fileNote}</p>}
          {fileError && <Alert tone="error">{fileError}</Alert>}
          <div className="field">
            <label htmlFor="allowlist-text">Accession Number（一行一筆，也可以直接貼上）</label>
            <textarea
              id="allowlist-text"
              className="textarea"
              value={text}
              onChange={(e) => update(e.target.value)}
              aria-describedby="allowlist-hint"
              spellCheck={false}
            />
            <span id="allowlist-hint" className="field__hint">
              最多 16 個字元，只能用英數字、句點、底線、連字號。清空後儲存代表不限制。目前輸入 {parsed.length} 筆。
            </span>
          </div>
          {bad.length > 0 && (
            <Alert tone="warning">
              格式不符 {bad.length} 筆：{bad.slice(0, 5).join('、')}
              {bad.length > 5 ? '…' : ''}。儲存時會被拒絕，請先修正。
            </Alert>
          )}
        </div>
        <div className="adm-allow__diff" aria-label="與目前清單的差異" role="group">
          <dl className="adm-allow__counts">
            <div>
              <dt>新清單</dt>
              <dd>
                <strong>{parsed.length}</strong> 筆
              </dd>
            </div>
            <div>
              <dt>目前</dt>
              <dd>
                <strong>{initial.length}</strong> 筆
              </dd>
            </div>
          </dl>
          <dl className="adm-allow__delta">
            <dt>與目前清單的差異</dt>
            <dd className="adm-allow__added">
              新增 <strong>{added.length}</strong>
            </dd>
            <dd className="adm-allow__removed">
              移除 <strong>{removed.length}</strong>
            </dd>
          </dl>
        </div>
      </div>

      {changed && (
        <details open className="adm-allow__preview">
          <summary>
            <h3 id="allowlist-preview" className="adm-subhead">
              預覽（{rows.length} 筆）
            </h3>
          </summary>
          <div className="table-wrap">
            <table aria-label="變更預覽">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Accession 編號</th>
                  <th scope="col">目前狀態</th>
                  <th scope="col">變更後狀態</th>
                  <th scope="col">變更說明</th>
                </tr>
              </thead>
              <tbody>
                {previewRows.map((r, i) => (
                  <tr key={r.accession}>
                    <td>{(previewPage - 1) * 20 + i + 1}</td>
                    <th scope="row" className="mono">
                      {r.accession}
                    </th>
                    <td>
                      <StateBadge included={r.before} unlimited={initial.length === 0} />
                    </td>
                    <td>
                      <StateBadge included={r.after} unlimited={parsed.length === 0} />
                    </td>
                    <td>{added.includes(r.accession) ? '新增' : removed.includes(r.accession) ? '移除' : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {previewPager}
        </details>
      )}

      <Alert tone="info">
        清空清單表示不限制。此清單是本專案的影像範圍：清單外的影像匯入後會進「待審核」，計畫主持人或管理者通過前，網頁、API、DICOMweb 都看不到；從影像儲傳系統取得時會直接拒絕。專案已有的影像因這次修改落到清單外時，儲存後會自動送審。
      </Alert>

      {impact && (
        <ConfirmDialog
          title="這次修改會影響專案裡已有的影像"
          confirmLabel="確定儲存"
          tone="primary"
          busy={busy}
          busyLabel="儲存中…"
          onConfirm={() => void save()}
          onCancel={() => setImpact(null)}
        >
          <ul className="adm-allow__impact">
            {impact.hidden.studies > 0 && (
              <li>
                <strong>{impact.hidden.accessions.length}</strong> 個 Accession（{impact.hidden.studies} 個檢查、{impact.hidden.instances} 張影像）
                會從影像清單隱藏，並自動送到「待審核」，由計畫主持人或管理者決定通過或駁回：
                <span className="mono">{impact.hidden.accessions.slice(0, 10).join('、')}{impact.hidden.accessions.length > 10 ? '…' : ''}</span>
              </li>
            )}
            {impact.blank.studies > 0 && (
              <li>
                <strong>{impact.blank.studies}</strong> 個檢查（{impact.blank.instances} 張影像）沒有 Accession Number，設定清單後會看不到，也無法送審；需要的話請先清空清單或補上單號後重新匯入。
              </li>
            )}
            {impact.released.accessions.length > 0 && (
              <li>
                <strong>{impact.released.accessions.length}</strong> 個審核中的 Accession（{impact.released.instances} 張影像）會直接改為「審核通過」並出現在影像清單：
                <span className="mono">{impact.released.accessions.slice(0, 10).join('、')}{impact.released.accessions.length > 10 ? '…' : ''}</span>
              </li>
            )}
          </ul>
        </ConfirmDialog>
      )}

      {/* 儲存失敗的原因放在儲存鈕旁 */}
      <ApiErrorAlert error={error} />
      <div className="adm-allow__foot">
        <label className="checkbox adm-allow__confirm">
          <input type="checkbox" checked={confirmed} disabled={!changed} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>
            <strong>已確認變更範圍</strong>
            <span className="field__hint">我已檢視上述清單與差異，確認內容正確。</span>
          </span>
        </label>
        <div className="row-actions">
          <button type="button" className="btn btn--secondary" disabled={busy || parsed.length === 0} onClick={() => update('')}>
            清空清單
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !changed || !confirmed}>
            儲存清單
          </button>
        </div>
      </div>
    </form>
  );
}

/**
 * Accession Number 清單的編輯元件（設計稿 B07，給管理區的專案頁用；寫入需要 Admin）。
 * projectId：要設定的專案；onSaved：儲存成功後通知（選用）。
 * 元件自己讀取目前清單、上傳或貼上新清單、儲存前顯示差異並要求確認。
 */
export function AllowlistEditor({ projectId, projectName, onSaved }: { projectId: number; projectName?: string; onSaved?: (list: string[]) => void }) {
  const { api } = useSession();
  const list = useResource(() => api.get<Allowlist>(`/api/projects/${projectId}/imaging/accession-allowlist`), [projectId]);
  const [notice, setNotice] = useState<string | null>(null);
  const items = list.data?.accession_numbers ?? [];
  return (
    <div className="adm-allowlist">
      <p className="text-muted">
        用 DICOM 影像中的識別號或單號（Accession Number，標籤 0008,0050）限制{projectName ? `專案「${projectName}」` : '這個專案'}能看的資料，與一般篩選分開。設定後網頁、API、DICOMweb 都只看得到清單內的影像。數據管理頁只能看，不能修改。
      </p>
      <ApiErrorAlert error={list.error} />
      <Toast message={notice} onClose={() => setNotice(null)} />
      {list.loading && !list.data && <p role="status">載入中…</p>}
      {list.data && (
        <>
          <AllowlistForm
            key={items.join(',')}
            projectId={projectId}
            initial={items}
            onSaved={(saved) => {
              list.setData({ accession_numbers: saved });
              setNotice(saved.length ? `已儲存 Accession Number 清單，共 ${saved.length} 筆` : '已清空 Accession Number 清單，影像不受限制');
              onSaved?.(saved);
            }}
          />
          <AllowlistView items={items} />
        </>
      )}
    </div>
  );
}
