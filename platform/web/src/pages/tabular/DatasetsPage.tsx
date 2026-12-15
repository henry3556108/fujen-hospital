import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { Icon } from '../../components/Icon';
import { SlideOver, Toast } from '../../components/ui';
import { useProjectAccess } from '../data/access';
import { ReportView } from './ReportView';
import type { Dataset, ValidationReport } from './types';
import { UploadForm } from './UploadForm';
import { WindowAggregatePanel } from './WindowAggregatePanel';

/**
 * TC-B01-10 資料集列表、CSV 上傳與驗證報告。
 * 列上的「驗證報告」用滑出面板顯示；上傳結果接在上傳表單的按鈕下方（UploadForm 自己顯示），成功訊息用浮動提示。
 */
export function DatasetsPage() {
  const { api, project } = useSession();
  const { can, missing } = useProjectAccess();
  // 建立、刪除資料集需要 Training 權限（與後端一致）
  const writable = can('training');
  const base = `/api/projects/${project!.id}/tabular/datasets`;
  const datasets = useResource(() => api.get<Dataset[]>(base), [project!.id]);
  const [report, setReport] = useState<{ dataset: Dataset; report?: ValidationReport; error?: unknown } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [deleting, setDeleting] = useState<Dataset | null>(null);
  const [busy, setBusy] = useState(false);

  async function showReport(d: Dataset) {
    setReport({ dataset: d });
    try {
      const r = await api.get<ValidationReport>(`${base}/${d.id}/report`);
      setReport((cur) => (cur?.dataset.id === d.id ? { dataset: d, report: r } : cur));
    } catch (e) {
      setReport((cur) => (cur?.dataset.id === d.id ? { dataset: d, error: e } : cur));
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setError(null);
    try {
      await api.delete(`${base}/${deleting.id}`);
      setNotice(`已刪除資料集「${deleting.name}」`);
      setReport(null);
      setDeleting(null);
      datasets.reload();
    } catch (e) {
      // 失敗：視窗留著，原因顯示在確認鈕上方
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="rd-section-head">
        <div>
          <h2>結構式資料</h2>
          <p className="text-muted">結構式資料（CSV），例如從病歷或 Excel 匯出的檢驗值、診斷。上傳後可資料視覺化、選 Target 欄位並整理，再用來訓練。</p>
        </div>
        {writable && (
          // 跳到下方上傳表單；主要按鈕是表單裡的「上傳並驗證」（03 規格 4.1）
          <a className="btn btn--secondary" href="#upload-csv">
            <Icon name="upload" /> 上傳 CSV
          </a>
        )}
      </div>
      {!writable && <Alert tone="info">{missing('training', '上傳或刪除資料集')}可以資料視覺化與做醫學統計分析。</Alert>}
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={datasets.error} />
      <div className="table-wrap">
        <table aria-label="資料集列表">
          <thead>
            <tr>
              <th scope="col">資料集</th>
              <th scope="col">原始檔名</th>
              <th scope="col" className="num">
                總列數
              </th>
              <th scope="col" className="num">
                有效列
              </th>
              <th scope="col" className="num">
                拒絕列
              </th>
              <th scope="col">上傳者</th>
              <th scope="col">上傳時間</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {datasets.loading && !datasets.data && (
              <tr>
                <td colSpan={8} role="status">
                  載入中…
                </td>
              </tr>
            )}
            {datasets.data?.map((d) => (
              <tr key={d.id}>
                <th scope="row">
                  <Link to={`/data/tabular/${d.id}`}>{d.name}</Link>
                </th>
                <td className="mono">{d.original_filename}</td>
                <td className="num">{d.total_rows}</td>
                <td className="num">{d.valid_rows}</td>
                <td className="num">{d.rejected_rows}</td>
                <td>{d.created_by}</td>
                <td>{formatTime(d.created_at)}</td>
                <td>
                  <div className="rd-actions">
                    <Link to={`/data/tabular/${d.id}/view`} className="btn btn--secondary btn--small" aria-label={`資料視覺化 ${d.name}`}>
                      資料視覺化
                    </Link>
                    <Link to={`/data/tabular/${d.id}/prepare`} className="btn btn--secondary btn--small" aria-label={`資料清洗 ${d.name}`}>
                      資料清洗
                    </Link>
                    <button type="button" className="btn btn--ghost btn--small" aria-label={`驗證報告 ${d.name}`} onClick={() => void showReport(d)}>
                      驗證報告
                    </button>
                    {writable && (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        aria-label={`刪除 ${d.name}`}
                        onClick={() => {
                          setError(null);
                          setDeleting(d);
                        }}
                      >
                        刪除
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {datasets.data?.length === 0 && (
              <tr>
                <td colSpan={8}>這個專案還沒有資料集</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <SlideOver open={report !== null} title="驗證報告" width="44rem" onClose={() => setReport(null)}>
        {report && (
          <>
            <ApiErrorAlert error={report.error} />
            {!report.report && !report.error && <p role="status">載入中…</p>}
            {report.report && <ReportView report={report.report} title={`「${report.dataset.name}」的驗證報告`} />}
          </>
        )}
      </SlideOver>

      {writable && (
        <UploadForm
          datasets={datasets.data ?? []}
          onUploaded={(r, replaced) => {
            setNotice(replaced ? `已取代資料集「${r.dataset.name}」` : `已建立資料集「${r.dataset.name}」`);
            datasets.reload();
          }}
          onBatchCreated={(r) => {
            setNotice(`已建立資料集「${r.dataset.name}」`);
            datasets.reload();
          }}
        />
      )}
      {(datasets.data?.length ?? 0) > 0 && (
        <WindowAggregatePanel
          datasets={datasets.data ?? []}
          writable={writable}
          // 建立成功的訊息由面板自己顯示在「建立資料集」旁，這裡只重新載入列表
          onCreated={() => datasets.reload()}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title="刪除資料集"
          confirmLabel="確認刪除"
          busy={busy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        >
          <ApiErrorAlert error={error} />
          <p>
            確定要刪除資料集「<strong>{deleting.name}</strong>」嗎？檔案與前處理設定會一併刪除，此動作無法復原。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
