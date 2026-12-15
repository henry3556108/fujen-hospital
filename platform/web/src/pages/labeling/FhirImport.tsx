// 從平台整合的 FHIR Server 取得診斷結果（招標五-6「查詢線上資料庫取得診斷結果建立標註資料集」）：
// 依專案內影像的病歷號查 Condition／DiagnosticReport，寫成研究層級分類標註，建立新資料集或加入既有。
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { usePaged } from '../../components/ui';
import type { FhirDiagnosisType, LabelingApi } from './api';
import type { CsvResult, CsvRowStatus, LabelDataset } from './types';

const ROW_STATUS: Record<CsvRowStatus, string> = {
  matched: '已標註',
  unmatched: '查無診斷或研究',
  conflict: '診斷衝突',
  invalid: '資料不完整',
};

const TYPES: { value: FhirDiagnosisType; label: string }[] = [
  { value: 'Condition', label: '診斷（Condition）' },
  { value: 'DiagnosticReport', label: '檢查報告結論（DiagnosticReport）' },
];

export function FhirImport({
  labeling,
  datasets,
  onDone,
  defaultDatasetId,
  bare,
}: {
  labeling: LabelingApi;
  datasets: LabelDataset[];
  onDone: () => void;
  defaultDatasetId?: number;
  bare?: boolean;
}) {
  const [types, setTypes] = useState<FhirDiagnosisType[]>(['Condition', 'DiagnosticReport']);
  const [target, setTarget] = useState<'new' | 'existing'>(defaultDatasetId !== undefined ? 'existing' : 'new');
  const [name, setName] = useState('FHIR 診斷結果');
  const [existing, setExisting] = useState(defaultDatasetId !== undefined ? String(defaultDatasetId) : '');
  const [result, setResult] = useState<CsvResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const classification = datasets.filter((d) => d.task === 'classification');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (types.length === 0) return setError(new Error('請至少勾選一種診斷資料'));
    if (target === 'new' && !name.trim()) return setError(new Error('請輸入新資料集的名稱'));
    if (target === 'existing' && !existing) return setError(new Error('請選擇要加入的資料集'));
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const dest = target === 'new' ? { datasetName: name.trim() } : { datasetId: Number(existing) };
      setResult(await labeling.classifyFhir(dest, types));
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const problems = result?.results.filter((r) => r.status !== 'matched') ?? [];
  // 未標註的病人可能很多：分頁顯示
  const { rows: problemRows, pager } = usePaged(problems, { label: '未標註的病人分頁' });
  return (
    <section className={bare ? 'stack' : 'ui-card lb-csv section'} aria-labelledby={bare ? undefined : 'fhir-import-title'}>
      {bare ? null : (
        <h2 id="fhir-import-title" className="ui-card__title">
          從 FHIR Server 取得診斷結果
        </h2>
      )}
      <p className="text-muted">
        用專案內影像的病歷號查詢平台整合的 FHIR Server，取得病人的診斷（Condition）或檢查報告結論（DiagnosticReport），一次完成分類標註。同一位病人有不同診斷時不會標註，請在下方清單確認。
      </p>
      <form className="lb-csv-form" aria-label="從 FHIR Server 取得診斷結果" onSubmit={submit} noValidate>
        <fieldset className="field">
          <legend>要查詢的診斷資料</legend>
          {TYPES.map((t) => (
            <label key={t.value} className="checkbox-row">
              <input
                type="checkbox"
                checked={types.includes(t.value)}
                onChange={(e) => setTypes((cur) => (e.target.checked ? [...cur, t.value] : cur.filter((x) => x !== t.value)))}
              />
              {t.label}
            </label>
          ))}
        </fieldset>
        <fieldset className="field section">
          <legend>匯入到哪一份標註資料集</legend>
          <label className="checkbox-row">
            <input type="radio" name="fhir-target" checked={target === 'new'} onChange={() => setTarget('new')} />
            建立新資料集（只含這次取得的標註）
          </label>
          {target === 'new' ? (
            <div className="field">
              <label htmlFor="fhir-dataset-name">資料集名稱</label>
              <input id="fhir-dataset-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
          ) : null}
          <label className="checkbox-row">
            <input
              type="radio"
              name="fhir-target"
              checked={target === 'existing'}
              disabled={classification.length === 0}
              onChange={() => setTarget('existing')}
            />
            加入既有資料集{classification.length === 0 ? '（目前沒有分類資料集）' : ''}
          </label>
          {target === 'existing' ? (
            <div className="field">
              <label htmlFor="fhir-dataset">資料集</label>
              <select id="fhir-dataset" className="select" value={existing} onChange={(e) => setExisting(e.target.value)}>
                <option value="">請選擇</option>
                {classification.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </fieldset>
        {/* 錯誤放在送出鈕旁邊 */}
        <ApiErrorAlert error={error} />
        <button type="submit" className="btn btn--primary lb-csv-form__submit" disabled={busy}>
          {busy ? '查詢中…' : '查詢並匯入'}
        </button>
      </form>

      {result ? (
        <div className="stack section" data-testid="fhir-result">
          <Alert tone={problems.length === 0 ? 'success' : 'warning'}>
            共查詢 {new Set(result.results.map((r) => r.key)).size} 位病人：已標註 {result.annotated_studies} 個研究（新增 {result.created}、更新{' '}
            {result.updated}、未變動 {result.unchanged}），查無診斷或研究 {result.unmatched} 筆，診斷衝突 {result.conflict} 筆。
          </Alert>
          {result.dataset_id ? (
            <p>
              <Link to={`/labeling/datasets/${result.dataset_id}`}>查看這份標註資料集</Link>
            </p>
          ) : null}
          {problems.length > 0 ? (
            <div className="table-wrap">
              <table aria-label="未標註的病人">
                <caption className="lb-table-caption">未標註的病人（{problems.length} 筆）</caption>
                <thead>
                  <tr>
                    <th scope="col">病歷號</th>
                    <th scope="col">診斷</th>
                    <th scope="col">狀態</th>
                    <th scope="col">原因</th>
                  </tr>
                </thead>
                <tbody>
                  {problemRows.map((r) => (
                    <tr key={r.row}>
                      <th scope="row">{r.key}</th>
                      <td>{r.label || '（無）'}</td>
                      <td>{ROW_STATUS[r.status]}</td>
                      <td>{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {pager}
        </div>
      ) : null}
    </section>
  );
}
