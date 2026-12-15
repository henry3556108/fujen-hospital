// G1-14：FHIR → 研究用結構式資料集。對應規則是「院內資料 → FHIR」；這裡把本專案 FHIR 的病人與檢驗結果
// 攤平成「一位病人一列」，建成「數據管理 → 結構式資料」的資料集。後端：POST /api/projects/{id}/fhir/export-dataset。
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert, Card, SlideOver, Toast } from '../../components/ui';

interface ExportResult {
  dataset: { id: number; name: string };
  patients: number;
  observations: number;
  encounters: number;
  columns: string[];
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function ExportDatasetCard({ onDone }: { onDone?: () => void }) {
  const { api, project } = useSession();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function start() {
    setName(`FHIR 病人與檢驗 ${today()}`);
    setError(null);
    setOpen(true);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<ExportResult>(`/api/projects/${project!.id}/fhir/export-dataset`, { name: name.trim() });
      setResult(r);
      setOpen(false);
      setNotice(`已建立結構式資料集「${r.dataset.name}」：${r.patients} 位病人、${r.columns.length} 個欄位`);
      onDone?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="匯出成研究資料集"
      extra={
        <button type="button" className="btn btn--primary" onClick={start}>
          匯出成結構式資料集
        </button>
      }
    >
      <p className="text-muted">
        把本專案 FHIR 的病人（Patient）、檢驗結果（Observation）與就診（Encounter）整理成一位病人一列的表，建成「數據管理 → 結構式資料」的資料集，
        之後可以照一般資料集探索與建模。同一種檢驗有多筆時取最新一筆。
      </p>
      {result && (
        <p role="status">
          最近一次：「{result.dataset.name}」，{result.patients} 位病人、{result.observations} 筆檢驗、{result.encounters} 筆就診。
          <Link to="/data/tabular">到結構式資料查看</Link>
        </p>
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
      <SlideOver open={open} title="匯出成結構式資料集" onClose={() => setOpen(false)}>
        <form aria-label="匯出成結構式資料集" className="stack" onSubmit={submit} noValidate>
          <div className="field">
            <label htmlFor="fhir-export-name">資料集名稱（必填）</label>
            <input id="fhir-export-name" className="input" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
          </div>
          <p className="text-muted">欄位：病歷號、性別、生日、就診次數、最近就診開始時間，以及每一種檢驗的數值與檢驗時間（欄名用檢驗名稱與單位，例如「AFP（ng/mL）」）。</p>
          <ApiErrorAlert error={error} />
          <div className="row-actions">
            <button type="submit" className="btn btn--primary" disabled={busy || !name.trim()}>
              {busy ? '匯出中…' : '開始匯出'}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setOpen(false)}>
              取消
            </button>
          </div>
        </form>
      </SlideOver>
    </Card>
  );
}
