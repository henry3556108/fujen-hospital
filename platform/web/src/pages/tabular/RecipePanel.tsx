// 前處理範本（Recipe）：把目前的前處理步驟存成專案內具名的範本（同名再存是新版本），或把範本套用到這個資料集。
// 套用只把步驟放進上方的「前處理步驟」，要按「儲存前處理步驟」才會存進這個資料集的 Target／Feature 設定。
import { useState } from 'react';
import { withQuery } from '../../api/client';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { stepSummary } from './StepsEditor';
import type { CatalogueItem, Step } from './types';

export interface Recipe {
  id: number;
  name: string;
  version: number;
  description: string;
  steps: Step[];
  step_names: string[];
  required_columns: string[];
  source_dataset_id: number | null;
  source_dataset_name: string;
  created_by: string;
  created_at: string;
  versions?: number;
}

interface Applied {
  recipe: Recipe;
  steps: Step[];
  row_count: number;
  columns: { name: string }[];
}

/** 資料集 API 的根（.../tabular/datasets/{id}）→ 專案的範本 API（.../tabular/recipes）。 */
export function recipesBase(datasetBase: string): string {
  return datasetBase.replace(/\/datasets\/\d+$/, '/recipes');
}

export function RecipePanel({ base, datasetId, steps, catalogue, writable, onApply }: {
  base: string; datasetId: number; steps: Step[]; catalogue: CatalogueItem[]; writable: boolean; onApply: (steps: Step[]) => void;
}) {
  const { api } = useSession();
  const root = recipesBase(base);
  const [reload, setReload] = useState(0);
  const list = useResource(() => api.get<Recipe[]>(root), [root, reload]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [chosen, setChosen] = useState('');
  const [versionId, setVersionId] = useState<number | null>(null);
  const versions = useResource<Recipe[]>(
    () => (chosen ? api.get<Recipe[]>(withQuery(root, { name: chosen })) : Promise.resolve([])),
    [root, chosen, reload],
  );
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'one' | 'all' | null>(null);
  const shown = versions.data?.find((v) => v.id === versionId) ?? versions.data?.[0];

  async function run(action: () => Promise<string>) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      setNotice(await action());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const save = () => run(async () => {
    const saved = await api.post<Recipe>(root, { name, steps, dataset_id: datasetId, description });
    setReload((n) => n + 1);
    setChosen(saved.name);
    setVersionId(saved.id);
    return `已存成範本「${saved.name}」第 ${saved.version} 版（${saved.steps.length} 個步驟）。`;
  });

  const apply = () => run(async () => {
    if (!shown) return '';
    const out = await api.post<Applied>(`${root}/${shown.id}/apply`, { dataset_id: datasetId });
    onApply(out.steps);
    return `已套用範本「${shown.name}」第 ${shown.version} 版：${out.steps.length} 個步驟已放進前處理步驟，套用後 ${out.row_count} 列、${out.columns.length} 欄。`
      + '確認無誤後請按「儲存前處理步驟」才會存進這個資料集。';
  });

  const remove = (all: boolean) => run(async () => {
    if (!shown) return '';
    const out = await api.delete<{ deleted: number }>(withQuery(`${root}/${shown.id}`, { all_versions: all ? 'true' : null }));
    setConfirm(null);
    setVersionId(null);
    if (all) setChosen('');
    setReload((n) => n + 1);
    return all ? `已刪除範本「${shown.name}」的全部 ${out.deleted} 個版本。` : `已刪除範本「${shown.name}」第 ${shown.version} 版。`;
  });

  const names = list.data ?? [];
  return (
    <section className="stack" aria-labelledby="recipe-title">
      <h4 id="recipe-title">前處理範本</h4>
      <p className="field__hint">
        把這裡的前處理步驟存成範本，同一個專案的其他資料集就能直接套用。同名再存一次會變成新版本，舊版本仍可查看與套用。
      </p>
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <ApiErrorAlert error={error} />
      <ApiErrorAlert error={list.error} />
      {writable ? (
        <fieldset className="fieldset-plain stack" aria-label="存成範本">
          <div className="field">
            <label htmlFor="recipe-name">範本名稱</label>
            <input id="recipe-name" className="input" list="recipe-names" value={name} maxLength={128}
              onChange={(e) => setName(e.target.value)} />
            <datalist id="recipe-names">
              {names.map((r) => <option key={r.name} value={r.name} />)}
            </datalist>
          </div>
          <div className="field">
            <label htmlFor="recipe-description">說明（選填）</label>
            <input id="recipe-description" className="input" value={description} maxLength={1000}
              onChange={(e) => setDescription(e.target.value)} />
          </div>
          {names.some((r) => r.name === name.trim()) ? (
            <p className="field__hint" data-testid="recipe-new-version">
              已有同名範本，會存成第 {(names.find((r) => r.name === name.trim())?.version ?? 0) + 1} 版。
            </p>
          ) : null}
          <button type="button" className="btn btn--secondary btn--small" disabled={busy || !steps.length || !name.trim()} onClick={() => void save()}>
            存成範本
          </button>
          {!steps.length ? <p className="field__hint">先加入至少一個前處理步驟才能存成範本。</p> : null}
        </fieldset>
      ) : null}
      {names.length ? (
        <fieldset className="fieldset-plain stack" aria-label="套用範本">
          <div className="field">
            <label htmlFor="recipe-pick">範本</label>
            <select id="recipe-pick" className="select" value={chosen} onChange={(e) => { setChosen(e.target.value); setVersionId(null); }}>
              <option value="">請選擇</option>
              {names.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name}（最新第 {r.version} 版，共 {r.versions} 版）
                </option>
              ))}
            </select>
          </div>
          {chosen && versions.data?.length ? (
            <div className="field">
              <label htmlFor="recipe-version">版本</label>
              <select id="recipe-version" className="select" value={shown?.id ?? ''} onChange={(e) => setVersionId(Number(e.target.value))}>
                {versions.data.map((v) => (
                  <option key={v.id} value={v.id}>
                    第 {v.version} 版（{v.created_by}，{formatTime(v.created_at)}）
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {shown && shown.name === chosen ? (
            <>
              <dl className="kv" data-testid="recipe-detail">
                <dt>步驟</dt>
                <dd>{shown.steps.map((s) => stepSummary(s, catalogue)).join(' → ')}</dd>
                <dt>需要的欄位</dt>
                <dd>{shown.required_columns.join('、') || '無（只用自動選欄位的步驟）'}</dd>
                <dt>來源</dt>
                <dd>{shown.source_dataset_name || '—'}{shown.description ? `；${shown.description}` : ''}</dd>
              </dl>
              {writable ? (
                <div className="toolbar">
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => void apply()}>
                    套用範本
                  </button>
                  <button type="button" className="btn btn--danger btn--small" disabled={busy} onClick={() => setConfirm('one')}>
                    刪除這個版本
                  </button>
                  {(versions.data?.length ?? 0) > 1 ? (
                    <button type="button" className="btn btn--danger btn--small" disabled={busy} onClick={() => setConfirm('all')}>
                      刪除全部版本
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="field__hint">你的權限只能查看範本；套用、存成範本與刪除需要訓練權限。</p>
              )}
            </>
          ) : null}
        </fieldset>
      ) : (
        list.data ? <p className="text-muted">這個專案還沒有前處理範本。</p> : null
      )}
      {confirm && shown ? (
        <ConfirmDialog
          title={confirm === 'all' ? `刪除範本「${shown.name}」的全部版本？` : `刪除範本「${shown.name}」第 ${shown.version} 版？`}
          confirmLabel="刪除"
          busy={busy}
          onConfirm={() => void remove(confirm === 'all')}
          onCancel={() => setConfirm(null)}
        >
          已套用到資料集的步驟不受影響（已存在各資料集的設定裡）。刪除後無法復原。
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
