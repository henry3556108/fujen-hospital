// 線上推論測試：以目前登入的帳號經 Gateway 呼叫已部署模型的程式呼叫端點（POST /api/inference/{name}/predict），
// 看回應長什麼樣子。授權與稽核和程式呼叫完全相同：不在授權帳號中的帳號會收到 403，並留下拒絕的稽核紀錄。
import { useState, type FormEvent } from 'react';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { FileInput } from '../../components/FileInput';
import type { Model } from '../inference/api';
import type { Deployment, OnlinePrediction, TrainingApi } from '../training/api';
import '../inference/inference.css';

const titleOf = (d: Deployment) => d.title || d.name;
const isImage = (d: Deployment, model?: Model) => (d.model_kind ?? model?.kind ?? '').startsWith('image_');

/** 結構式模型的範例輸入：模型的每個特徵一欄，值留空讓使用者填。 */
export function sampleRows(model?: Model): string {
  const names = model?.card.inputs?.map((i) => i.name) ?? model?.card.features ?? ['欄位名稱'];
  return JSON.stringify({ rows: [Object.fromEntries(names.map((n) => [n, null]))] }, null, 2);
}

/** 解析輸入的 JSON；格式不對時丟出看得懂的錯誤。 */
export function parseRows(text: string): { rows: Record<string, unknown>[] } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('輸入不是有效的 JSON，請檢查括號與引號');
  }
  const rows = (body as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || !rows.length || !rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
    throw new Error('請以 {"rows": [{欄位: 值}, …]} 的格式輸入，至少一筆');
  }
  return { rows: rows as Record<string, unknown>[] };
}

/** onDone：呼叫成功後通知（部署頁用來重新載入推論紀錄）。 */
export function TryCall({ api, deployments, modelOf, onDone }: {
  api: TrainingApi; deployments: Deployment[]; modelOf: (id: number) => Model | undefined; onDone?: () => void;
}) {
  const { me } = useSession();
  const [selectedId, setSelectedId] = useState(deployments[0]?.id ?? 0);
  const deployment = deployments.find((d) => d.id === selectedId) ?? deployments[0];
  const model = deployment ? modelOf(deployment.model_id) : undefined;
  const [text, setText] = useState(() => sampleRows(model));
  const [files, setFiles] = useState<File[]>([]);
  const [reply, setReply] = useState<OnlinePrediction | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  if (!deployment) return null;
  const image = isImage(deployment, model);
  const allowed = !!me && (Boolean(deployment.open_to_all) || deployment.allowed_users.includes(me.username));

  function choose(id: number) {
    const next = deployments.find((d) => d.id === id);
    setSelectedId(id);
    setText(sampleRows(next ? modelOf(next.model_id) : undefined));
    setFiles([]);
    setReply(null);
    setError(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setReply(null);
    setBusy(true);
    try {
      if (image && !files.length) throw new Error('請選擇至少一個影像檔');
      setReply(await api.callDeployment(deployment.endpoint, image ? files : parseRows(text)));
      onDone?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="線上推論測試" className="stack" onSubmit={submit} noValidate>
      <h3>線上推論測試</h3>
      <p className="text-muted">
        以你目前登入的帳號呼叫上面的端點，和資訊人員用程式呼叫完全相同（也會留下稽核紀錄、記在推論服務歷史紀錄）。只有「授權帳號」名單中的帳號（部署設為「開放給所有帳號」時，任何帳號）會成功；呼叫會列在該部署的「推論紀錄」。
      </p>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="call-deployment">要呼叫的部署</label>
          <select id="call-deployment" className="select" value={String(deployment.id)} onChange={(e) => choose(Number(e.target.value))}>
            {deployments.map((d) => (
              <option key={d.id} value={d.id}>
                {titleOf(d)}（{d.name}）
              </option>
            ))}
          </select>
        </div>
      </div>
      {allowed ? null : (
        <Alert tone="warning">
          你（{me?.username}）不在「{titleOf(deployment)}」的授權帳號中，呼叫會被拒絕（403）。要線上推論測試，請先在「修改授權帳號」把自己加入。
        </Alert>
      )}
      {image ? (
        <div className="field">
          <label htmlFor="call-files">影像檔（DICOM、PNG、NIfTI…，可選多個）</label>
          <FileInput id="call-files" multiple onFiles={setFiles} />
        </div>
      ) : (
        <div className="field">
          <label htmlFor="call-body">送出的 JSON</label>
          <textarea id="call-body" className="input training-log" rows={6} value={text} spellCheck={false}
            onChange={(e) => setText(e.target.value)} />
          <span className="field__hint">把 null 換成病人的數值；可以放多筆，一次最多 1000 筆。</span>
        </div>
      )}
      <ApiErrorAlert error={error} />
      <div className="row-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? '呼叫中…' : `送出線上推論測試（POST ${deployment.endpoint}）`}
        </button>
      </div>
      {reply ? (
        <div className="stack">
          <Alert tone="success">呼叫成功（推論紀錄 #{reply.inference_id}）。</Alert>
          {/* 回應可能很長：收合起來，展開後整段顯示，不另開固定高度的捲動框 */}
          <details className="training-details" open={!image}>
            <summary>回應內容（JSON）</summary>
            <pre className="inference-reply" aria-label="線上推論測試的回應">{JSON.stringify(reply, null, 2)}</pre>
          </details>
        </div>
      ) : null}
    </form>
  );
}
