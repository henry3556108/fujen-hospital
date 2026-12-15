// 建模管理（B-05）：外框與分頁（訓練紀錄／訓練設定／原始程式碼與專案包），以及「訓練設定」頁：
// 搜尋、套用（開建立訓練任務精靈帶入）、複製、修改、刪除；設定與資料集目前的設定不一致時列出差異並可套用。
// 2026-12-15 版面規則：清單分頁；點一列從右側滑出詳情，「修改」「新增訓練設定」也在滑出面板裡；完成後用浮動提示通知。
import { useState } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useSession } from '../../auth/SessionContext';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { Badge, Card, Icon, InfoList, PageHeader, SegmentBar, SlideOver, Tabs, Toast, usePaged } from '../../components/ui';
import { KIND_NAMES } from '../inference/api';
import { versionNumber } from './NewTrainingPage';
import { labelDatasetIdOf, useTrainingApi, type Catalogue, type RunStatus, type TrainingApi, type TrainingSetting, type StageLock } from './api';
import { SettingForm } from './SettingForm';
import { useHasPermission } from './ModelExport';
import { stageNames } from './stages';
import { emptyForm, formFromSetting, planApplyDataset, settingDifference, type ApplyPlan, type FormState } from './settingForm';
import type { TargetFeature } from '../tabular/types';
import '../../styles/pages.css';
import './training.css';

/** 建模管理的外框：標題與分頁；「原始程式碼與專案包」另需 Coding。 */
export function TrainingLayout() {
  const api = useTrainingApi();
  const canCode = useHasPermission('coding');
  const tabs = [
    { to: '/training', label: '訓練紀錄', end: true },
    { to: '/training/settings', label: '訓練設定', end: false },
    ...(canCode ? [{ to: '/training/code', label: '原始程式碼與專案包', end: false }] : []),
  ];
  return (
    <>
      <PageHeader
        title="建模管理"
        subtitle="選好訓練種類與資料送出訓練，在這裡查看每次訓練的結果與訓練設定。"
        actions={
          <Link className="btn btn--primary" to="/training/new">
            <Icon name="play" />
            建立訓練任務
          </Link>
        }
      >
        <Tabs label="建模管理分頁" items={tabs} />
      </PageHeader>
      {api ? <Outlet /> : <Alert tone="info">你尚未加入任何專案，請聯絡管理者將你加入專案。</Alert>}
    </>
  );
}

/** 舊網址 /training?dataset=ID（資料集頁「用這份資料建立訓練任務」）轉到精靈。 */
export function LegacyDatasetRedirect({ children }: { children: React.ReactNode }) {
  const [params] = useSearchParams();
  const dataset = params.get('dataset');
  if (dataset) return <Navigate to={`/training/new?tabular=${encodeURIComponent(dataset)}`} replace />;
  return <>{children}</>;
}

/** 訓練設定頁。 */
export function SettingsPage() {
  const api = useTrainingApi();
  return api ? <Settings key={api.projectId} api={api} /> : null;
}

/** 舊名稱：訓練設定頁。 */
export const TrainingPage = SettingsPage;

/** 結構式設定與資料集目前的設定真的不同時，回傳資料集的設定（可套用）與一句話說明差在哪裡。 */
function outdated(s: TrainingSetting, saved: Record<number, TargetFeature | null>): { tf: TargetFeature; text: string } | null {
  if (s.config.source.type !== 'tabular' || !s.config.tabular) return null;
  const tf = saved[s.config.source.dataset_id];
  if (!tf) return null;
  const text = settingDifference(s.config.tabular, tf.config);
  return text ? { tf, text } : null;
}

/** 剛送出的訓練：訊息跟著狀態更新，不會在完成後還寫「目前等待中」。 */
export function submittedNotice(id: number, name: string, status: RunStatus): { text: string; tone: 'success' | 'info' | 'error' } {
  switch (status) {
    case 'preparing':
      return { text: `已送出訓練 #${id}（${name}），正在準備資料（打包訓練影像，資料量大時需要幾分鐘），完成後自動排進佇列。`, tone: 'info' };
    case 'running':
      return { text: `訓練 #${id}（${name}）訓練中，完成後會顯示結果。`, tone: 'info' };
    case 'succeeded':
      return { text: `訓練 #${id}（${name}）已完成。`, tone: 'success' };
    case 'failed':
      return { text: `訓練 #${id}（${name}）失敗，原因在下方。`, tone: 'error' };
    case 'cancelled':
      return { text: `訓練 #${id}（${name}）已取消。`, tone: 'info' };
    default:
      return { text: `已送出訓練 #${id}（${name}），目前等待中。`, tone: 'success' };
  }
}

/** 搜尋：名稱、建立者、種類名稱。 */
export function matchSetting(s: Pick<TrainingSetting, 'name' | 'created_by' | 'updated_by' | 'kind'>, q: string): boolean {
  const text = q.trim().toLowerCase();
  if (!text) return true;
  return [s.name, s.created_by, s.updated_by, KIND_NAMES[s.kind]].some((v) => (v ?? '').toLowerCase().includes(text));
}

function Settings({ api }: { api: TrainingApi }) {
  const { me } = useSession();
  const catalogue = useResource(() => api.catalogue(), [api]);
  const settings = useResource(() => api.settings(), [api]);
  const datasets = useResource(() => api.datasets().catch(() => []), [api]);
  const labelSets = useResource(() => api.labelDatasets().catch(() => []), [api]);
  const datasetIds = [...new Set((settings.data ?? []).flatMap((s) => (s.config.source.type === 'tabular' ? [s.config.source.dataset_id] : [])))];
  const saved = useResource(
    async () => Object.fromEntries(await Promise.all(datasetIds.map(async (id) => [id, await api.targetFeature(id).catch(() => null)] as const))),
    [api, datasetIds.join(','), settings.data],
  );
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  // 「只看我建立的」記住使用者的選擇：切到其他分頁再回來不會自動勾回（walk A2 #16）
  const [mineOnly, setMineOnlyState] = useState(() => readMineOnly(me?.username));
  const setMineOnly = (value: boolean) => {
    setMineOnlyState(value);
    writeMineOnly(me?.username, value);
  };
  const [editor, setEditor] = useState<{ form: FormState; editing: TrainingSetting | null; key: number; locks?: StageLock[] } | null>(null);
  // 修改／新增表單有沒有改過（關閉面板前確認）
  const [editorDirty, setEditorDirty] = useState(false);
  const location = useLocation();
  const savedName = (location.state as { saved?: string } | null)?.saved;
  const [notice, setNotice] = useState(savedName ? `已儲存訓練設定「${savedName}」。` : '');

  const [selected, setSelected] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [deleting, setDeleting] = useState<TrainingSetting | null>(null);
  const [applying, setApplying] = useState<{ setting: TrainingSetting; plan: ApplyPlan } | null>(null);

  const all = settings.data ?? [];
  const mine = (s: TrainingSetting) => s.created_by === me?.username || s.updated_by === me?.username;
  const visible = all.filter((s) => (!mineOnly || mine(s)) && matchSetting(s, query));
  const { rows: pageRows, pager } = usePaged(visible, { label: '訓練設定分頁' });

  if (catalogue.error) return <ApiErrorAlert error={catalogue.error} />;
  if (!catalogue.data) return <p role="status">載入中…</p>;
  const cat: Catalogue = catalogue.data;
  const others = all.filter((s) => !mine(s)).length;
  const datasetName = (id: number) => datasets.data?.find((d) => d.id === id)?.name ?? `資料集 #${id}`;

  async function act(work: () => Promise<string>) {
    setError(null);
    setNotice('');
    try {
      setNotice(await work());
    } catch (err) {
      setError(err);
    }
  }

  async function edit(s: TrainingSetting) {
    setError(null);
    setNotice('');
    try {
      const fresh = await api.setting(s.id); // 以伺服器存的版本為準
      // 由匯入檔控制的階段：表單上對應的欄位停用
      const locks = s.locked_stages?.length ? (await api.stages(s.id)).stages.flatMap((x) => (x.locked ? [x.locked] : [])) : [];
      setSelected(null);
      setEditorDirty(false);
      setEditor({ form: formFromSetting(cat, fresh), editing: fresh, key: Date.now(), locks });
    } catch (err) {
      setError(err);
    }
  }

  /** 不改設定直接送出，送出後進入該次訓練頁。 */
  async function submit(s: TrainingSetting) {
    setError(null);
    try {
      const run = await api.submit(s.id, 'template');
      navigate(`/training/runs/${run.id}`, { state: { submitted: s.name } });
    } catch (err) {
      setError(err);
    }
  }

  function copy(s: TrainingSetting) {
    void act(async () => {
      const out = await api.copySetting(s.id); // 伺服器自動取不重複的名稱
      settings.reload();
      return `已複製為「${out.name}」。`;
    });
  }

  /** 套用資料集設定：Target 要換時先確認任務類型（分類／迴歸）是否相符，不符時跳確認視窗列出會變更的內容。 */
  function apply(s: TrainingSetting, tf: TargetFeature) {
    void act(async () => {
      setSelected(null); // 確認視窗與結果都在頁面上，先收起詳情面板
      const tabular = s.config.tabular!;
      const columns = tabular.target !== tf.config.target ? await api.processedColumns(tf.dataset_id, tf.config.steps) : [];
      const plan = planApplyDataset(s.kind, tabular, tf.config, columns);
      if (plan.mismatch) {
        setApplying({ setting: s, plan });
        return '';
      }
      return saveApplied(s, plan.full, false);
    });
  }

  async function saveApplied(s: TrainingSetting, tabular: NonNullable<TrainingSetting['config']['tabular']>, keep: boolean) {
    await api.updateSetting(s.id, s.name, { ...s.config, tabular });
    settings.reload();
    return keep
      ? `已把資料集的 Feature 與前處理套用到「${s.name}」，Target 維持「${tabular.target}」。`
      : `已把資料集目前的欄位與前處理套用到「${s.name}」。`;
  }

  function confirmApply(which: 'keep' | 'full') {
    const target = applying;
    setApplying(null);
    if (!target) return;
    const tabular = which === 'keep' ? target.plan.keepTarget : target.plan.full;
    if (!tabular) return;
    void act(() => saveApplied(target.setting, tabular, which === 'keep'));
  }

  function remove() {
    const target = deleting;
    setDeleting(null);
    if (!target) return;
    void act(async () => {
      await api.deleteSetting(target.id);
      if (editor?.editing?.id === target.id) setEditor(null);
      settings.reload();
      return `已刪除訓練設定「${target.name}」。`;
    });
  }

  // 詳情面板：點了才打開（selected 為 null 時關閉）
  const current = all.find((s) => s.id === selected) ?? null;
  const labelName = (id: number | null | undefined) => {
    const ds = id ? labelSets.data?.find((d) => d.id === id) : null;
    return ds ? `${ds.name}・第 ${versionNumber(ds)} 版` : id ? `標註資料集 #${id}` : '影像';
  };
  const dataText = (s: TrainingSetting) => (s.config.source.type === 'tabular' ? datasetName(s.config.source.dataset_id) : labelName(labelDatasetIdOf(s.config)));
  const diffOf = (s: TrainingSetting) => {
    const locked = s.locked_stages ?? [];
    // 標註或前處理由匯入檔控制時，不提供套用資料集設定（資料集的設定不影響這份訓練設定）
    return locked.includes('labels') || locked.includes('preprocess') ? null : outdated(s, saved.data ?? {});
  };
  const editorTitle = editor ? (editor.editing ? `修改訓練設定「${editor.editing.name}」` : '新增訓練設定') : '';

  return (
    <div className="stack">
      {/* 設計稿 B02：清單卡（標題、篩選列、表格）；點一列從右側滑出詳情 */}
      <Card
        title="訓練設定"
        className="trn-settings-card"
        extra={
          // 頁首已有實心「建立訓練任務」，這裡用次要樣式
          <button type="button" className="btn btn--secondary" onClick={() => { setNotice(''); setSelected(null); setEditorDirty(false); setEditor({ form: emptyForm(cat), editing: null, key: Date.now() }); }}>
            新增訓練設定
          </button>
        }
      >
        <p className="text-muted">管理常用的訓練設定。點一列查看詳情；按「套用」會開啟建立訓練任務並帶入這份設定，確認後送出；每次送出訓練時也會一併存下設定。</p>
        {current ? null : <ApiErrorAlert error={error} />}
        <ApiErrorAlert error={settings.error} />
        <div className="trn-filter">
          <label htmlFor="settings-search" className="visually-hidden">搜尋設定</label>
          <input id="settings-search" className="input" type="search" value={query} placeholder="搜尋設定：名稱、建立者或任務" onChange={(e) => setQuery(e.target.value)} />
          <label className="checkbox">
            <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
            只看我建立的
          </label>
          {mineOnly && others > 0 ? <span className="text-muted">（另有 {others} 份其他人的設定）</span> : null}
        </div>
        {settings.data && all.length === 0 ? (
          <p className="text-muted">還沒有訓練設定。按「建立訓練任務」送出第一次訓練，設定會自動存在這裡。</p>
        ) : null}
        {settings.data && all.length > 0 && visible.length === 0 ? <p className="text-muted">沒有符合條件的設定。取消「只看我建立的」或換個搜尋字。</p> : null}
        {visible.length > 0 ? (
            <div className="table-wrap">
              <table className="table trn-settings-table" aria-label="訓練設定清單">
                <thead>
                  <tr>
                    <th scope="col">設定名稱</th>
                    <th scope="col">任務類型</th>
                    <th scope="col">資料版本</th>
                    <th scope="col">最後修改</th>
                    <th scope="col">
                      <span className="visually-hidden">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((s) => {
                    const locked = s.locked_stages ?? [];
                    return (
                      <tr key={s.id} aria-selected={current?.id === s.id} onClick={() => { setError(null); setSelected(s.id); }}>
                        <th scope="row">
                          {s.name}
                          {locked.length ? (
                            <span className="badge status-badge status-badge--info" data-testid="locked-stages">匯入控制：{stageNames(locked)}</span>
                          ) : null}
                        </th>
                        <td>{KIND_NAMES[s.kind]}</td>
                        <td>
                          {dataText(s)}
                          {diffOf(s) ? (
                            <>
                              {' '}
                              <Badge tone="warning">資料集設定已變更</Badge>
                            </>
                          ) : null}
                        </td>
                        <td>
                          {s.updated_by}，{formatTime(s.updated_at)}
                        </td>
                        <td>
                          {/* 每列留常用操作（完整名稱放在 aria-label）；複製、刪除與詳細內容在詳情面板 */}
                          <div className="trn-row-actions" onClick={(e) => e.stopPropagation()}>
                            <button type="button" className="trn-link-btn" aria-label={`送出訓練「${s.name}」`} onClick={() => void submit(s)}>
                              送出訓練
                            </button>
                            <Link className="trn-link-btn" aria-label={`套用「${s.name}」`} to={`/training/new?setting=${s.id}`}>
                              套用
                            </Link>
                            <button type="button" className="trn-link-btn" aria-label={`修改「${s.name}」`} onClick={() => void edit(s)}>
                              修改
                            </button>
                            <Link className="trn-link-btn" aria-label={`各階段處理程式碼「${s.name}」`} to={`/training/code?setting=${s.id}`}>
                              各階段處理程式碼
                            </Link>
                            <button type="button" className="ui-icon-btn" aria-label={`查看「${s.name}」的詳細設定`} aria-pressed={current?.id === s.id}
                              onClick={() => { setError(null); setSelected(s.id); }}>
                              <Icon name="chevron-right" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
        ) : null}
        {pager}
      </Card>

      {current ? (
        <SettingDetail
          key={current.id}
          setting={current}
          dataText={dataText(current)}
          diff={diffOf(current)}
          error={error}
          onClose={() => { setError(null); setSelected(null); }}
          onCopy={() => copy(current)}
          onDelete={() => { setSelected(null); setDeleting(current); }}
          onSubmit={() => void submit(current)}
          onApplyDataset={(tf) => apply(current, tf)}
        />
      ) : null}

      <SlideOver open={editor !== null} title={editorTitle} width="48rem" dirty={editorDirty} dirtyMessage="訓練設定還沒儲存。"
        onClose={() => setEditor(null)}>
        {editor ? (
          <SettingForm
            key={editor.key}
            api={api}
            catalogue={cat}
            initial={editor.form}
            editing={editor.editing}
            locks={editor.locks}
            inPanel
            onDirty={() => setEditorDirty(true)}
            onCancel={() => setEditor(null)}
            onSaved={(s) => {
              setNotice(editor.editing ? `已儲存訓練設定「${s.name}」的修改。` : `已新增訓練設定「${s.name}」。`);
              setEditor(null);
              setEditorDirty(false);
              settings.reload();
            }}
          />
        ) : null}
      </SlideOver>

      <Toast message={notice} onClose={() => setNotice('')} />

      {applying ? <ApplyMismatchDialog setting={applying.setting} plan={applying.plan} onChoose={confirmApply} onCancel={() => setApplying(null)} /> : null}

      {deleting ? (
        <ConfirmDialog title="刪除訓練設定" confirmLabel="刪除" onConfirm={remove} onCancel={() => setDeleting(null)}>
          確定要刪除訓練設定「{deleting.name}」嗎？已送出的訓練與模型不受影響。
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/**
 * 六-8：資料集設定的 Target 與這份設定的任務類型不符（例如迴歸設定要換成分類欄位）時的確認視窗。
 * 預設做法是保留原本的 Target、只套用 Feature 與前處理：任務類型跟著 Target，換掉 Target 等於改變這份設定要預測的東西。
 * 非數值的 Target 不能當迴歸的結果，此時不提供「仍要全部套用」。
 */
function ApplyMismatchDialog({ setting, plan, onChoose, onCancel }: {
  setting: TrainingSetting;
  plan: ApplyPlan;
  onChoose: (which: 'keep' | 'full') => void;
  onCancel: () => void;
}) {
  const fullButton = plan.fullAllowed ? (
    <button type="button" className="btn btn--secondary" onClick={() => onChoose('full')}>
      仍要全部套用（Target 也換）
    </button>
  ) : null;
  return (
    <ConfirmDialog
      title="任務類型不符"
      confirmLabel={plan.keepTarget ? `保留 Target「${plan.keepTarget.target}」，套用其他設定` : '知道了'}
      cancelLabel={plan.keepTarget ? '取消' : '關閉'}
      onConfirm={() => (plan.keepTarget ? onChoose('keep') : onCancel())}
      onCancel={onCancel}
      extraActions={plan.keepTarget ? fullButton : null}
      tone="primary"
    >
      <span className="stack" data-testid="apply-mismatch">
        <span>{plan.mismatch}</span>
        <span>全部套用到「{setting.name}」會變更：</span>
        <ul>
          {plan.changes.map((c) => <li key={c}>{c}</li>)}
        </ul>
        {plan.keepTarget ? (
          <span>
            建議保留 Target「{plan.keepTarget.target}」，只套用其他設定
            {plan.keepChanges.length ? `（${plan.keepChanges.join('；')}）` : '（其他設定已相同，不會有變更）'}。
            要改成預測「{plan.full.target}」，請按「建立訓練任務」另建一份設定。
          </span>
        ) : (
          <span>這份設定原本的 Target 在資料集前處理後已不能使用，無法只套用其他設定；請按「修改」調整，或按「建立訓練任務」另建一份設定。</span>
        )}
        {!plan.fullAllowed && plan.keepTarget ? <span>非數值欄位不能設為迴歸的結果，所以不能把 Target 換成「{plan.full.target}」。</span> : null}
      </span>
    </ConfirmDialog>
  );
}

/** 訓練設定的詳情（設計稿 B02，從右側滑出）：資料、資料分群、任務類型、進階參數，以及套用並建立訓練任務。 */
function SettingDetail({ setting, dataText, diff, error, onClose, onCopy, onDelete, onSubmit, onApplyDataset }: {
  setting: TrainingSetting;
  dataText: string;
  diff: { tf: TargetFeature; text: string } | null;
  error: unknown;
  onClose: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onSubmit: () => void;
  onApplyDataset: (tf: TargetFeature) => void;
}) {
  const c = setting.config;
  const kfold = c.validation?.method === 'kfold' ? c.validation.folds : 0;
  const params = Object.entries(c.hyperparameters ?? {});
  const items = [
    { label: '資料版本', value: dataText },
    {
      label: '資料分群',
      value: kfold ? (
        `測試集 ${Math.round(c.split.test * 1000) / 10}%，其餘做 ${kfold} 折交叉驗證`
      ) : (
        <SegmentBar label="資料分群" segments={[
          { label: '訓練集', value: c.split.train },
          { label: '驗證集', value: c.split.validation },
          { label: '測試集', value: c.split.test },
        ]} />
      ),
    },
    { label: '任務類型', value: KIND_NAMES[setting.kind] },
    ...(c.tabular
      ? [
          { label: 'Target 欄位', value: c.tabular.target || '—' },
          { label: 'Feature 欄位', value: c.tabular.features.length ? `${c.tabular.features.length} 個欄位` : '—' },
          { label: '演算法', value: c.tabular.algorithm },
        ]
      : []),
    ...(c.image?.labels?.length ? [{ label: 'Label', value: c.image.labels.join('、') }] : []),
  ];
  return (
    <SlideOver
      open
      title={setting.name}
      width="30rem"
      onClose={onClose}
      footer={
        <>
          {error ? <div className="trn-footer-error"><ApiErrorAlert error={error} /></div> : null}
          {/* 畫面寫短字（設計稿 B02），完整名稱留在 aria-label */}
          <button type="button" className="btn btn--secondary" aria-label={`複製「${setting.name}」`} onClick={onCopy}>
            複製
          </button>
          <button type="button" className="btn btn--danger" aria-label={`刪除「${setting.name}」`} onClick={onDelete}>
            刪除
          </button>
          <button type="button" className="btn btn--secondary" onClick={onSubmit}>
            不修改，直接送出訓練
          </button>
          <Link className="btn btn--primary" to={`/training/new?setting=${setting.id}`}>
            套用並建立訓練任務
          </Link>
        </>
      }
    >
      {diff ? (
        <Alert tone="warning">
          <span className="stack">
            <strong>與資料集設定不同</strong>
            <span data-testid="setting-difference">{diff.text}</span>
            <button type="button" className="btn btn--small btn--secondary" onClick={() => onApplyDataset(diff.tf)}>
              套用資料集設定到「{setting.name}」
            </button>
          </span>
        </Alert>
      ) : null}
      <InfoList items={items} />
      {params.length ? (
        <details className="trn-full">
          <summary>進階參數設定</summary>
          <dl className="trn-params">
            {params.flatMap(([k, v]) => [<dt key={`k-${k}`}>{k}</dt>, <dd key={`v-${k}`}>{String(v)}</dd>])}
          </dl>
        </details>
      ) : null}
      <p className="field__hint">
        建立者 {setting.created_by}；刪除設定不會刪除已送出的訓練與模型。
      </p>
    </SlideOver>
  );
}

const MINE_ONLY_KEY = 'training-settings-mine-only';

/** 「只看我建立的」的選擇存在這個瀏覽器分頁（sessionStorage，依帳號）；沒存過預設勾選。讀寫失敗當成預設。 */
export function readMineOnly(username: string | undefined): boolean {
  try {
    const v = window.sessionStorage.getItem(`${MINE_ONLY_KEY}:${username ?? ''}`);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

function writeMineOnly(username: string | undefined, value: boolean) {
  try {
    window.sessionStorage.setItem(`${MINE_ONLY_KEY}:${username ?? ''}`, value ? '1' : '0');
  } catch {
    // 無法存（例如瀏覽器停用儲存）：只在這次畫面有效
  }
}
