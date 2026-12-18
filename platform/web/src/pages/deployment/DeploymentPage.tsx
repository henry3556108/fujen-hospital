// AI 模型部署（B-06 部署）：模型清單與下載、部署並設定權限（顯示名稱、授權帳號或開放給所有帳號；技術名稱由伺服器產生）、
// 修改授權帳號、每個部署的推論紀錄、停止部署；端點、curl、Token 收在「給資訊人員：程式呼叫方式」，下方可用目前的帳號線上推論測試端點。
// 授權帳號可輸入帳號開頭再點選（/user-lookup，不需要 Admin）。
// 入口規則是 Prediction（看模型清單）；部署、下載模型的 API 需要 Training，沒有時只顯示清單與說明。
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { KIND_NAMES, STATUS_NAMES, displayName, isImageModel, type Model } from '../inference/api';
import { ModelName } from '../inference/ModelName';
import { parseUsers, useTrainingApi, type Deployment, type TrainingApi } from '../training/api';
import { downloadAndSave, useHasPermission } from '../training/ModelExport';
import { useUserLookup } from '../../api/userLookup';
import { UserPicker } from '../../components/UserPicker';
import { platformTokenSteps } from '../../components/apiToken';
import { Card, CodeBlock, SlideOver, Toast, usePaged } from '../../components/ui';
import { TryCall } from './TryCall';
import { TryPredict } from './TryPredict';
import '../training/training.css';

/** 由模型名稱建議顯示名稱：模型名稱是「訓練設定名稱-run編號」，預設用訓練設定名稱。 */
export function suggestTitle(name: string): string {
  return name.replace(/-run\d+$/, '') || name;
}

export function DeploymentPage() {
  const api = useTrainingApi();
  return (
    <>
      <h1>AI 模型部署</h1>
      {api ? <Deployments key={api.projectId} api={api} /> : <Alert tone="info">你尚未加入任何專案，請聯絡管理者將你加入專案。</Alert>}
    </>
  );
}

/** 模型部署與推論服務 › 模型部署：只處理一個模型（modelId）的部署、授權、端點與線上推論測試。 */
export function SharePanel({ modelId }: { modelId: number }) {
  const api = useTrainingApi();
  return api ? <Deployments key={`${api.projectId}-${modelId}`} api={api} modelId={modelId} /> : null;
}

function Deployments({ api, modelId }: { api: TrainingApi; modelId?: number }) {
  const canTrain = useHasPermission('training');
  const lookup = useUserLookup();
  const models = useResource(() => api.models(), [api]);
  const deployments = useResource(
    () => (canTrain ? api.deployments().then((list) => (modelId ? list.filter((d) => d.model_id === modelId) : list)) : Promise.resolve([])),
    [api, canTrain, modelId],
  );
  // 成功用右上 Toast；錯誤顯示在觸發的按鈕旁（模型清單、部署表單、已部署清單、修改授權面板）
  const [done, setDone] = useState('');
  type Where = 'models' | 'deploy' | 'list' | 'access';
  const [failure, setFailure] = useState<{ where: Where; error: unknown } | null>(null);
  const errorAt = (where: Where) => (failure?.where === where ? failure.error : null);
  // 線上推論測試成功後遞增，讓推論紀錄重新載入
  const [called, setCalled] = useState(0);
  const [params] = useSearchParams();
  const wanted = modelId ?? (Number(params.get('model')) || null);
  const [form, setForm] = useState({ model: wanted ? String(wanted) : '', title: '', users: '', all: false });
  const formRef = useRef<HTMLFormElement>(null);
  const [prefilled, setPrefilled] = useState(false);
  // 從建模管理「部署並設定權限」進來：預選模型、建議顯示名稱、捲到部署表單（表單固定在頁面上，不是點列後才打開的，所以不用滑出面板）
  useEffect(() => {
    if (!wanted || prefilled || !models.data) return;
    const m = models.data.find((x) => x.id === wanted);
    if (!m) return;
    setPrefilled(true);
    setForm((f) => ({ ...f, model: String(m.id), title: f.title || suggestTitle(m.name) }));
    window.setTimeout(() => {
      formRef.current?.scrollIntoView?.({ block: 'start' });
      formRef.current?.querySelector<HTMLInputElement>('#dep-users')?.focus();
    }, 0);
  }, [wanted, prefilled, models.data]);
  // 修改授權帳號（滑出面板）：saved 是打開時的設定，用來判斷有沒有還沒儲存的修改
  const [editing, setEditing] = useState<{ id: number; users: string; all: boolean; saved: { users: string; all: boolean } } | null>(null);
  const [removing, setRemoving] = useState<Deployment | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  // 剛部署的結果：部署清單重新載入前，說明文字也要顯示實際部署的顯示名稱（walk B #14）
  const [lastDeployed, setLastDeployed] = useState<Deployment | null>(null);

  if (models.error) return <ApiErrorAlert error={models.error} />;
  if (!models.data) return <p role="status">載入中…</p>;
  const modelOf = (id: number) => models.data!.find((m) => m.id === id);
  const selected = modelOf(Number(form.model)) ?? models.data[0] ?? null;
  // 這個模型已部署時，說明文字與顯示名稱欄位的提示用實際部署的名稱，不用由模型名稱推得的預設值
  const deployedSelected = selected
    ? (deployments.data ?? []).find((d) => d.model_id === selected.id) ?? (lastDeployed?.model_id === selected.id ? lastDeployed : undefined)
    : undefined;
  const shownTitle = form.title.trim() || (deployedSelected ? titleOf(deployedSelected) : selected ? suggestTitle(selected.name) : '這個模型');

  async function act(where: Where, call: () => Promise<string>) {
    setFailure(null);
    setDone('');
    try {
      setDone(await call());
    } catch (err) {
      setFailure({ where, error: err });
    }
  }

  function deploy(e: FormEvent) {
    e.preventDefault();
    if (!selected) return;
    const users = parseUsers(form.users);
    if (!users.length && !form.all) {
      setDone('');
      return setFailure({ where: 'deploy', error: new Error('請填要授權的帳號，例如 md01；或勾選「開放給所有帳號」') });
    }
    void act('deploy', async () => {
      const d = await api.deploy({ model_id: selected.id, title: form.title.trim() || suggestTitle(selected.name), allowed_users: users,
        ...(form.all ? { open_to_all: true } : {}) });
      setLastDeployed(d);
      deployments.reload();
      models.reload();
      setForm({ model: String(d.model_id), title: '', users: '', all: false });
      return sharedMessage(d);
    });
  }

  function saveAccess(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    void act('access', async () => {
      const d = await api.setAccess(editing.id, parseUsers(editing.users), editing.all);
      deployments.reload();
      setEditing(null);
      return `已更新「${titleOf(d)}」的授權帳號：${audience(d)}。` + outsideNote(d);
    });
  }

  function undeploy() {
    const target = removing;
    setRemoving(null);
    if (!target) return;
    void act('list', async () => {
      await api.undeploy(target.id);
      deployments.reload();
      models.reload();
      return `已停止部署「${titleOf(target)}」。專案成員仍可在「模型部署與推論服務」使用這個模型，但程式呼叫的端點不再接受呼叫。`;
    });
  }

  return (
    <div className="stack">
      {!canTrain ? (
        <Alert tone="info">部署模型、下載模型需要 Training 權限；如需使用，請聯絡專案負責人或系統管理者。要用模型預測，請到「推論」。</Alert>
      ) : null}
      <Toast message={done} onClose={() => setDone('')} duration={10_000} />

      {modelId ? null : (
      <section className="card section" aria-labelledby="dep-models-title">
        <h2 id="dep-models-title">模型</h2>
        {models.data.length === 0 ? (
          <Alert tone="info">
            這個專案還沒有訓練完成的模型。請先到<Link to="/training">建模管理</Link>訓練。
          </Alert>
        ) : (
          <div className="table-wrap">
            <table className="table" aria-label="可部署的模型">
              <thead>
                <tr>
                  <th scope="col">名稱</th>
                  <th scope="col">種類</th>
                  <th scope="col">建立</th>
                  {canTrain ? <th scope="col">操作</th> : null}
                </tr>
              </thead>
              <tbody>
                {models.data.map((m) => (
                  <tr key={m.id}>
                    <th scope="row">
                      <ModelName model={m} />
                    </th>
                    <td>{KIND_NAMES[m.kind]}</td>
                    <td>
                      {m.created_by}，{formatTime(m.created_at)}
                    </td>
                    {canTrain ? (
                      <td className="row-actions">
                        <button type="button" className="btn btn--small btn--secondary" onClick={() => void act('models', () => downloadAndSave(() => api.downloadModel(m.id)))}>
                          下載模型「{displayName(m)}」
                        </button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <ApiErrorAlert error={errorAt('models')} />
      </section>
      )}

      {canTrain && models.data.length > 0 ? (
        <form ref={formRef} aria-label="部署並設定權限" className="card section stack" onSubmit={deploy} noValidate>
          <h2>部署並設定權限</h2>
          {prefilled && !modelId ? <Alert tone="info">已選好剛訓練完成的模型「{selected ? displayName(selected) : ''}」，請填要授權的帳號後按「部署並設定權限」。</Alert> : null}
          <p data-testid="share-explain">
            部署後，同事（例如 md01）登入平台，點左側「模型部署與推論服務」，在模型清單找到「{shownTitle}」（標示「已授權給你」）打開，
            就能預測一位病人或多位病人。
          </p>
          <p className="field__hint">同一個專案中有 Prediction（模型部署與推論服務）權限的成員都看得到這個專案的模型；部署會把模型標示為「已授權給你」，並允許資訊人員用程式呼叫。</p>
          <div className="form-grid">
            {modelId ? null : (
            <div className="field">
              <label htmlFor="dep-model">模型</label>
              <select id="dep-model" className="select" value={selected ? String(selected.id) : ''}
                onChange={(e) => {
                  const m = modelOf(Number(e.target.value));
                  setForm({ ...form, model: e.target.value, title: m ? suggestTitle(m.name) : form.title });
                }}>
                {models.data.map((m) => (
                  <option key={m.id} value={m.id}>
                    {displayName(m)}（{KIND_NAMES[m.kind]}）
                  </option>
                ))}
              </select>
            </div>
            )}
            <div className="field">
              <label htmlFor="dep-title">顯示名稱（同事看到的名稱，可用中文）</label>
              <input id="dep-title" className="input" value={form.title} maxLength={128} placeholder={deployedSelected ? titleOf(deployedSelected) : selected ? suggestTitle(selected.name) : ''}
                onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="dep-users">授權帳號（以逗號分隔）</label>
              <UserPicker id="dep-users" value={form.users} placeholder={form.all ? '已開放給所有帳號，可不填' : '例如 md01'} lookup={lookup}
                onChange={(users) => setForm({ ...form, users })} />
            </div>
          </div>
          <OpenToAll id="dep-all" fresh checked={form.all} onChange={(all) => setForm({ ...form, all })} />
          <ApiErrorAlert error={errorAt('deploy')} />
          <div className="row-actions">
            <button type="submit" className="btn btn--primary">
              部署並設定權限
            </button>
          </div>
        </form>
      ) : null}

      {modelId ? null : <TryPredict models={models.data} initial={wanted ?? undefined} />}

      {canTrain ? (
        <section className="card section" aria-labelledby="dep-list-title">
          <h2 id="dep-list-title">已部署的模型</h2>
          <ApiErrorAlert error={deployments.error} />
          <ApiErrorAlert error={errorAt('list')} />
          {deployments.data && deployments.data.length === 0 ? <p className="text-muted">還沒有部署任何模型。</p> : null}
          {deployments.data && deployments.data.length > 0 ? (
            <div className="table-wrap">
              <table className="table" aria-label="已部署的模型">
                <thead>
                  <tr>
                    <th scope="col">名稱</th>
                    <th scope="col">模型</th>
                    <th scope="col">授權給</th>
                    <th scope="col">建立</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {deployments.data.map((d) => (
                    <tr key={d.id}>
                      <th scope="row">{titleOf(d)}</th>
                      <td className="text-muted">{d.model_name ?? modelOf(d.model_id)?.name ?? `#${d.model_id}`}</td>
                      <td>
                        {audience(d)}
                        {d.cannot_use_in_platform?.length ? (
                          <span className="field__hint">（{d.cannot_use_in_platform.join('、')} 不是本專案有推論權限的成員，平台上看不到）</span>
                        ) : null}
                        {d.stage_lock ? (
                          <span className="stack" data-testid="deployment-lock">
                            <span className="badge status-badge status-badge--info">匯入檔控制</span>
                            <span className="field__hint">
                              由 deploy.json 控制（{d.stage_lock.imported_by}，{formatTime(d.stage_lock.imported_at)} 匯入
                              {d.stage_lock.setting ? `，訓練設定「${d.stage_lock.setting.name}」` : ''}）。要修改授權帳號，請到建模管理的各階段處理程式碼改 deploy.json，或改回用介面設定。
                            </span>
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {d.created_by}，{formatTime(d.created_at)}
                      </td>
                      <td className="row-actions">
                        <button type="button" className="btn btn--small btn--secondary" disabled={Boolean(d.stage_lock)}
                          onClick={() => {
                            const saved = { users: d.allowed_users.join(', '), all: Boolean(d.open_to_all) };
                            setFailure(null);
                            setEditing({ id: d.id, ...saved, saved });
                          }}>
                          修改授權帳號「{titleOf(d)}」
                        </button>
                        <button type="button" className="btn btn--small btn--secondary" aria-pressed={viewing === d.id}
                          onClick={() => setViewing(viewing === d.id ? null : d.id)}>
                          推論紀錄「{titleOf(d)}」
                        </button>
                        <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(d)}>
                          停止部署「{titleOf(d)}」
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {deployments.data && deployments.data.length > 0 ? (
            <details className="training-details" data-testid="it-details">
              <summary>給資訊人員：程式呼叫方式</summary>
              <div className="stack">
                <p className="text-muted">
                  每個部署都有一個程式呼叫端點，可用 RESTful（經 Gateway）或 gRPC（主機的 50051 埠，方法 {GRPC_METHOD}）呼叫，兩者的 Token、授權與結果相同；呼叫者以「授權帳號」名單中的帳號（部署設為「開放給所有帳號」時，任何帳號）在「API 存取權杖」申請權杖，其他帳號會收到 403（gRPC 為 PERMISSION_DENIED）並留下稽核紀錄。
                </p>
                <div className="table-wrap">
                  <table className="table" aria-label="程式呼叫端點">
                    <thead>
                      <tr>
                        <th scope="col">名稱</th>
                        <th scope="col">技術名稱</th>
                        <th scope="col">呼叫端點</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deployments.data.map((d) => (
                        <tr key={d.id}>
                          <th scope="row">{titleOf(d)}</th>
                          <td>
                            <code>{d.name}</code>
                          </td>
                          <td className="training-endpoint">
                            <code>POST {d.endpoint}</code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <CallExample api={api} deployment={deployments.data[0]} model={modelOf(deployments.data[0].model_id)} />
              </div>
            </details>
          ) : null}
          {deployments.data && deployments.data.length > 0 ? (
            <TryCall key={`call-${deployments.data.map((d) => d.id).join(',')}`} api={api} deployments={deployments.data} modelOf={modelOf}
              onDone={() => setCalled((n) => n + 1)} />
          ) : null}
          {/* 推論紀錄放在線上推論測試下面：紀錄再長也不會把測試表單往下推；測試成功後自動重新載入 */}
          {viewing !== null && deployments.data?.some((d) => d.id === viewing) ? (
            <DeploymentRecords key={`records-${viewing}`} api={api} deployment={deployments.data.find((d) => d.id === viewing)!} refresh={called}
              onDownload={(id) => void act('list', () => downloadAndSave(() => api.downloadRecord(id)))} onClose={() => setViewing(null)} />
          ) : null}
        </section>
      ) : null}

      <SlideOver
        open={editing !== null}
        title={`修改授權帳號「${titleOf(deployments.data?.find((d) => d.id === editing?.id))}」`}
        onClose={() => setEditing(null)}
        dirty={!!editing && (editing.users !== editing.saved.users || editing.all !== editing.saved.all)}
        dirtyMessage="授權帳號還沒儲存。"
      >
        {editing ? (
          <form aria-label="修改授權帳號" onSubmit={saveAccess} className="stack" noValidate>
            <div className="field">
              <label htmlFor="dep-access">
                「{titleOf(deployments.data?.find((d) => d.id === editing.id))}」授權帳號（以逗號分隔）
              </label>
              <UserPicker id="dep-access" value={editing.users} lookup={lookup} onChange={(users) => setEditing({ ...editing, users })} />
            </div>
            <OpenToAll id="dep-access-all" checked={editing.all} onChange={(all) => setEditing({ ...editing, all })} />
            <ApiErrorAlert error={errorAt('access')} />
            <div className="row-actions">
              <button type="submit" className="btn btn--primary">
                儲存授權帳號
              </button>
              <button type="button" className="btn btn--secondary" onClick={() => setEditing(null)}>
                取消
              </button>
            </div>
          </form>
        ) : null}
      </SlideOver>

      {removing ? (
        <ConfirmDialog title="停止部署" confirmLabel="停止部署" onConfirm={undeploy} onCancel={() => setRemoving(null)}>
          確定要停止部署「{titleOf(removing)}」嗎？專案成員仍可在「模型部署與推論服務」使用這個模型，但程式呼叫的端點會立即停止接受呼叫。
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

const titleOf = (d?: Deployment) => (d ? d.title || d.name : '');

/** 「授權給」欄：開放給所有帳號，或授權帳號清單。 */
export function audience(d: Pick<Deployment, 'allowed_users' | 'open_to_all'>): string {
  return d.open_to_all ? '所有帳號（含之後新增的帳號）' : d.allowed_users.join('、') || '（無）';
}

/** 「開放給所有帳號」勾選框：之後新增的帳號也自動可以呼叫。
 * fresh：「部署並設定權限」表單用，是「這次要新增的部署」的設定，每次部署完會清空；已部署的設定看「授權給」欄或「修改授權帳號」表單。 */
function OpenToAll({ id, checked, onChange, fresh = false }: { id: string; checked: boolean; onChange: (checked: boolean) => void; fresh?: boolean }) {
  return (
    <div className="field">
      <label htmlFor={id} className="checkbox">
        <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> 開放給所有帳號
      </label>
      <p className="field__hint">
        勾選後，平台上所有帳號（包含之後才新增的帳號，不必是本專案成員）都可以用自己的 Token 程式呼叫這個部署，不必逐一填寫授權帳號；取消勾選後改回只有上面的授權帳號可以呼叫。
        另外，要在平台網頁內打開模型預測（左側「模型部署與推論服務」），帳號須是本專案有推論權限的成員。
        {fresh ? '這裡只設定這次要新增的部署；已部署的模型目前開放給誰，看下方「已部署的模型」的「授權給」欄，或按「修改授權帳號」。' : null}
      </p>
    </div>
  );
}

/** 招標七-9：一個部署的推論紀錄（經部署端點的呼叫，含下方的線上推論測試）。 */
function DeploymentRecords({ api, deployment, refresh, onDownload, onClose }: {
  api: TrainingApi; deployment: Deployment; refresh: number; onDownload: (id: number) => void; onClose: () => void;
}) {
  const records = useResource(() => api.deploymentRecords(deployment.id), [api, deployment.id, refresh]);
  const { rows, pager } = usePaged(records.data, { label: '推論紀錄分頁' });
  const title = titleOf(deployment);
  const box = useRef<HTMLElement>(null);
  // 從部署列打開：紀錄在線上推論測試下面，捲過去讓使用者看得到
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <section ref={box} className="stack" aria-label={`「${title}」的推論紀錄`}>
      <h3>「{title}」的推論紀錄</h3>
      <p className="field__hint">
        經這個部署端點的呼叫（程式呼叫與上方的「線上推論測試」），新的在前。同樣的紀錄也列在模型的「推論服務歷史紀錄」，「方式」欄顯示「程式呼叫」。
      </p>
      <ApiErrorAlert error={records.error} />
      {!records.data && !records.error ? <p role="status">載入中…</p> : null}
      {records.data && records.data.length === 0 ? <p className="text-muted">這個部署還沒有被呼叫過。</p> : null}
      {records.data && records.data.length > 0 ? (
        <div className="table-wrap">
          <table className="table" aria-label={`「${title}」的推論紀錄清單`}>
            <thead>
              <tr>
                <th scope="col">編號</th>
                <th scope="col">呼叫帳號</th>
                <th scope="col">筆數</th>
                <th scope="col">結果</th>
                <th scope="col">時間</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>#{r.id}</td>
                  <td>{r.user}</td>
                  <td>{r.count}</td>
                  <td>{r.status === 'failed' ? `失敗：${r.failure && r.failure.code !== 'other' && r.failure.code !== 'program' ? `${r.failure.title}（${r.message}）` : r.message}` : STATUS_NAMES[r.status]}</td>
                  <td>{formatTime(r.created_at)}</td>
                  <td className="row-actions">
                    {r.has_result ? (
                      <button type="button" className="btn btn--small btn--secondary" onClick={() => onDownload(r.id)}>
                        下載 #{r.id}
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {pager}
      <div className="row-actions">
        <button type="button" className="btn btn--secondary btn--small" onClick={() => records.reload()}>
          重新整理
        </button>
        <button type="button" className="btn btn--secondary btn--small" onClick={onClose}>
          關閉推論紀錄
        </button>
      </div>
    </section>
  );
}

function outsideNote(d: Deployment): string {
  return d.cannot_use_in_platform?.length
    ? `注意：${d.cannot_use_in_platform.join('、')} 不是本專案有推論權限的成員，登入後在「模型部署與推論服務」看不到這個模型；需要時請專案負責人把他加入專案。`
    : '';
}

function sharedMessage(d: Deployment): string {
  if (d.open_to_all) {
    return `已把「${titleOf(d)}」開放給所有帳號（含之後新增的帳號），任何帳號都能用自己的 Token 程式呼叫。` +
      `本專案有推論權限的成員登入後點左側「模型部署與推論服務」，打開模型「${titleOf(d)}」就能預測。`;
  }
  const people = d.allowed_users.join('、');
  return `已把「${titleOf(d)}」授權給 ${people}。他們登入後點左側「模型部署與推論服務」，打開模型「${titleOf(d)}」就能預測。` + outsideNote(d);
}

/**
 * 呼叫範例的一列資料：送「原始欄位」（模型卡的 inputs，與「一位病人」表單相同），不是 One-Hot 之後的欄位
 * （tumor_nodul_multinodular 這類欄位推論服務會自己算）。類別欄填第一個可用的值、數字欄填訓練集的最小值，
 * 照抄就能呼叫成功；舊模型沒有 inputs 時用 features。
 */
export function exampleRow(model?: Model): Record<string, string | number> {
  const inputs = model?.card.inputs?.length ? model.card.inputs : null;
  if (!inputs) return Object.fromEntries((model?.card.features ?? ['欄位名稱']).map((f) => [f, '…']));
  return Object.fromEntries(inputs.map((i) => [i.name, i.type === 'category' ? (i.values[0] ?? '…') : (i.min ?? '…')]));
}

/** 呼叫方式範例（curl）：結構式送 JSON rows，影像以 multipart 上傳 files。 */
export function curlExample(deployment: Pick<Deployment, 'endpoint'>, model?: Model): string {
  const image = model ? isImageModel(model.kind) : false;
  return image
    ? `curl -X POST "$GATEWAY${deployment.endpoint}" \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -F "files=@IM0001.dcm"`
    : `curl -X POST "$GATEWAY${deployment.endpoint}" \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ rows: [exampleRow(model)] })}'`;
}

/** gRPC 方法全名（platform/api/app/grpc_inference/inference.proto） */
export const GRPC_METHOD = 'aiplatform.inference.v1.Inference/Predict';

/** 招標七-8：gRPC 呼叫範例（grpcurl）。與 REST 相同的 Token、授權與結果；部署名稱放在 deployment 欄位。 */
export function grpcurlExample(deployment: Pick<Deployment, 'name'>, model?: Model): string {
  const image = model ? isImageModel(model.kind) : false;
  const head = [
    '# GRPC_ADDR：平台的 gRPC 位址（主機:50051）；TOKEN：與 curl 相同的 Token；inference.proto 按「下載 inference.proto」取得',
    '# ca.crt：平台憑證的 CA（院內 CA）；只是測試可把 -cacert ca.crt 換成 -insecure',
  ];
  if (image) {
    return [
      ...head,
      '# 影像檔以 base64 放在 files[].data',
      `grpcurl -proto inference.proto -cacert ca.crt \\`,
      '  -H "authorization: Bearer $TOKEN" \\',
      `  -d @ "$GRPC_ADDR" ${GRPC_METHOD} <<EOF`,
      `{"deployment": "${deployment.name}", "files": [{"name": "IM0001.dcm", "data": "$(base64 -w0 IM0001.dcm)"}]}`,
      'EOF',
    ].join('\n');
  }
  const body = JSON.stringify({ deployment: deployment.name, rows: [exampleRow(model)] });
  return [
    ...head,
    `grpcurl -proto inference.proto -cacert ca.crt \\`,
    '  -H "authorization: Bearer $TOKEN" \\',
    `  -d '${body}' \\`,
    `  "$GRPC_ADDR" ${GRPC_METHOD}`,
  ].join('\n');
}

/** 下載 inference.proto（gRPC 介面定義，需登入） */
function ProtoDownload({ api }: { api: TrainingApi }) {
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="stack">
      <div className="row-actions">
        <button type="button" className="btn btn--small btn--secondary"
          onClick={() => { setError(null); downloadAndSave(() => api.grpcProto()).catch(setError); }}>
          下載 inference.proto
        </button>
      </div>
      {error ? <ApiErrorAlert error={error} /> : null}
    </div>
  );
}

/** Python 呼叫範例（requests）：與 curl 相同的端點與欄位。 */
export function pythonCallExample(deployment: Pick<Deployment, 'endpoint'>, model?: Model): string {
  const image = model ? isImageModel(model.kind) : false;
  const row = exampleRow(model);
  const head = [
    'import os',
    'import requests',
    '',
    '# GATEWAY：平台 Gateway 網址；TOKEN：「授權帳號」名單中的帳號在「API 存取權杖」申請的權杖',
    'url = os.environ["GATEWAY"] + "' + deployment.endpoint + '"',
    'headers = {"Authorization": "Bearer " + os.environ["TOKEN"]}',
    '',
  ];
  const body = image
    ? ['with open("IM0001.dcm", "rb") as f:', '    r = requests.post(url, headers=headers, files=[("files", f)])']
    : [`rows = [{${Object.entries(row).map(([f, v]) => `"${f}": ${v === '…' ? '...' : JSON.stringify(v)}`).join(', ')}}]`, 'r = requests.post(url, headers=headers, json={"rows": rows})'];
  return [...head, ...body, 'r.raise_for_status()', 'print(r.json())'].join('\n');
}

function CallExample({ api, deployment, model }: { api: TrainingApi; deployment: Deployment; model?: Model }) {
  const example = curlExample(deployment, model);
  return (
    <div className="stack">
      <h3>呼叫範例（{deployment.name}）</h3>
      <div className="trn-chart-grid">
        <div className="stack">
          <h4>RESTful（curl）</h4>
          <pre className="training-log" aria-label={`「${deployment.name}」的呼叫範例`}>{example}</pre>
        </div>
        <div className="stack">
          <h4>gRPC（grpcurl）</h4>
          <pre className="training-log" aria-label={`「${deployment.name}」的 gRPC 呼叫範例`}>{grpcurlExample(deployment, model)}</pre>
          <ProtoDownload api={api} />
        </div>
      </div>
    </div>
  );
}

/** 模型部署與推論服務 › 模型部署 › 呼叫說明（設計稿 B11）：已部署的端點、取得 Token、curl 與 Python 範例。 */
export function CallGuide({ modelId }: { modelId: number }) {
  const api = useTrainingApi();
  const canTrain = useHasPermission('training');
  const models = useResource(() => (api ? api.models() : Promise.resolve([] as Model[])), [api]);
  const deployments = useResource(
    () => (api && canTrain ? api.deployments().then((list) => list.filter((d) => d.model_id === modelId)) : Promise.resolve([] as Deployment[])),
    [api, canTrain, modelId],
  );
  if (!canTrain) return <Alert tone="info">程式呼叫的端點與說明需要 Training 權限；如需使用，請聯絡專案負責人或系統管理者。</Alert>;
  const error = models.error ?? deployments.error;
  if (error) return <ApiErrorAlert error={error} />;
  if (!deployments.data || !models.data) return <p role="status">載入中…</p>;
  const model = models.data.find((m) => m.id === modelId);
  if (deployments.data.length === 0) {
    return (
      <Card title="呼叫說明">
        <p className="text-muted">這個模型還沒有部署。到「模型部署」授權給同事後，平台會產生程式呼叫端點，這裡會列出呼叫方式。</p>
      </Card>
    );
  }
  const first = deployments.data[0];
  return (
    <div className="stack">
      <Card title="呼叫說明">
        <ol className="stack">
          <li>以「授權帳號」名單中的帳號（部署設為「開放給所有帳號」時，任何帳號）登入平台，從右上角帳號選單的「API 存取權杖」申請權杖（沒有加入專案的帳號選「服務呼叫」）；其他帳號呼叫會收到 403（拒絕）並留下稽核紀錄。</li>
          <li>經 Gateway 以 POST 呼叫下表的端點，結構式模型送 JSON（rows），影像模型以 multipart 上傳 files；或用 gRPC 呼叫 {GRPC_METHOD}（主機的 50051 埠，deployment 填技術名稱，介面定義按「下載 inference.proto」取得）。</li>
          <li>回應是 JSON，格式與「線上推論測試」看到的相同；可先在「模型部署」頁下方線上推論測試確認。</li>
        </ol>
      </Card>
      <Card title="呼叫端點" flush>
        <div className="table-wrap">
          <table className="table" aria-label="這個模型的呼叫端點">
            <thead>
              <tr>
                <th scope="col">名稱</th>
                <th scope="col">技術名稱</th>
                <th scope="col">呼叫端點</th>
                <th scope="col">授權給</th>
              </tr>
            </thead>
            <tbody>
              {deployments.data.map((d) => (
                <tr key={d.id}>
                  <th scope="row">{titleOf(d)}</th>
                  <td>
                    <code>{d.name}</code>
                  </td>
                  <td className="training-endpoint">
                    <code>POST {d.endpoint}</code>
                  </td>
                  <td>{audience(d)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <div className="trn-chart-grid">
        <Card title={`curl 範例（${titleOf(first)}）`}>
          <CodeBlock code={platformTokenSteps()} title="取得 Token" />
          <CodeBlock code={curlExample(first, model)} title="curl" language="bash" lineNumbers={false} />
        </Card>
        <Card title={`gRPC 範例（${titleOf(first)}）`}>
          <CodeBlock code={grpcurlExample(first, model)} title="grpcurl" language="bash" lineNumbers={false} />
          {api ? <ProtoDownload api={api} /> : null}
        </Card>
        <Card title={`Python 範例（${titleOf(first)}）`}>
          <CodeBlock code={pythonCallExample(first, model)} title="call.py" language="python" />
        </Card>
      </div>
    </div>
  );
}
