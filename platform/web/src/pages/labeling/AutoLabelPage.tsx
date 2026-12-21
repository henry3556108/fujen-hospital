// 自動影像分類標註（B-03）：把影像送給自動影像標注服務，結果回存後可到標註工作台開啟修正。
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ApiError } from '../../api/client';
import { RejectionText, seriesProblem } from './rejection';
import { Badge, Card, PageHeader, SlideOver, usePaged } from '../../components/ui';
import { useLabelingApi, type LabelingApi } from './api';
import type { InstanceInfo, SeriesInfo } from './dicomweb';
import { formatDate } from './parts';
import { formatTime } from '../../components/format';
import { KIND_LABELS, STATUS_LABELS, annotationLabels, type Annotation, type AutolabelRun } from './types';
import { LABELING_SUBTITLE, LabelingNav } from './LabelingNav';
import { ActiveBatch, AutoLabelBatchForm, BatchPanel, BatchRecords } from './AutoLabelBatch';
import './labeling.css';

export function AutoLabelPage() {
  const labeling = useLabelingApi();
  if (!labeling) {
    return (
      <>
        <PageHeader title="影像標註" subtitle={LABELING_SUBTITLE} />
        <Alert tone="info">你尚未加入任何專案，請聯絡管理者將你加入專案。</Alert>
      </>
    );
  }
  return <AutoLabel key={labeling.projectId} labeling={labeling} />;
}

function AutoLabel({ labeling }: { labeling: LabelingApi }) {
  const models = useResource(() => labeling.models(), [labeling]);
  const summary = useResource(() => labeling.summary(), [labeling]);
  const runs = useResource(() => labeling.runs(), [labeling]);
  const batches = useResource(() => labeling.batches(), [labeling]);
  // 單張／批次
  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [activeBatch, setActiveBatch] = useState<number | null>(null);
  const [openBatch, setOpenBatch] = useState<number | null>(null);
  const [model, setModel] = useState('');
  const [studyUid, setStudyUid] = useState('');
  const [seriesList, setSeriesList] = useState<{ info: SeriesInfo; images: InstanceInfo[] }[]>([]);
  const [seriesUid, setSeriesUid] = useState('');
  const [sop, setSop] = useState('');
  const [imageError, setImageError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [last, setLast] = useState<{
    run: AutolabelRun;
    annotation: Annotation;
    replaced_annotation_ids?: number[];
    kept?: number[];
  } | null>(null);
  // 送出前提醒：這張影像已有的同模型、未修改草稿；有的話讓使用者選取代（預設）或保留另存
  const [drafts, setDrafts] = useState<Annotation[]>([]);
  const [replace, setReplace] = useState(true);
  const [draftsKey, setDraftsKey] = useState(0);
  // 查看已取代（或被取代的）草稿
  const [viewing, setViewing] = useState<number | null>(null);
  // 執行紀錄一次回傳全部（後端沒有分頁）：前端分頁，避免清單把頁面拉得很長
  const { rows: runRows, pager: runPager } = usePaged(runs.data, { label: '執行紀錄分頁' });

  const study = studyUid || summary.data?.studies[0]?.study_instance_uid || '';
  const images = seriesList.find((x) => x.info.seriesInstanceUid === seriesUid)?.images ?? [];
  const chosenModel = model || models.data?.[0]?.name || '';
  const requirements = models.data?.find((m) => m.name === chosenModel)?.requirements;
  const currentSeries = seriesList.find((x) => x.info.seriesInstanceUid === seriesUid);
  // 送出前檢查：3D 模型不收單張／切面不足／類型不符的序列，直接說明原因、不讓送出（API 也會再擋一次）
  const problem = currentSeries
    ? seriesProblem(requirements, { modality: currentSeries.info.modality ?? '', images: currentSeries.images.length })
    : null;

  useEffect(() => {
    if (!study) return;
    let cancelled = false;
    setSeriesList([]);
    setSeriesUid('');
    setSop('');
    setImageError(null);
    (async () => {
      // 研究可能有多個序列（例如定位片＋軸切）：全部列出，預設張數最多的序列（3D 推論需要整個序列）
      const series = await labeling.dicomweb.series(study);
      const all = await Promise.all(
        series.map(async (info) => ({ info, images: await labeling.dicomweb.instances(study, info.seriesInstanceUid) })),
      );
      if (!cancelled) {
        const best = all.reduce<(typeof all)[number] | undefined>((a, b) => (!a || b.images.length > a.images.length ? b : a), undefined);
        setSeriesList(all);
        setSeriesUid(best?.info.seriesInstanceUid ?? '');
        setSop(best?.images[0]?.sopInstanceUid ?? '');
      }
    })().catch((e: unknown) => !cancelled && setImageError(e));
    return () => {
      cancelled = true;
    };
  }, [labeling, study]);

  useEffect(() => {
    setDrafts([]);
    setReplace(true);
    if (!chosenModel || !sop) return;
    let cancelled = false;
    labeling
      .autolabelDrafts(chosenModel, sop)
      .then((rows) => !cancelled && setDrafts(rows))
      .catch(() => undefined); // 查不到就不提醒，送出時仍照預設取代
    return () => {
      cancelled = true;
    };
  }, [labeling, chosenModel, sop, draftsKey]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!chosenModel || !study || !sop) return;
    setBusy(true);
    setError(null);
    setLast(null);
    try {
      const keep = drafts.length > 0 && !replace;
      const result = await labeling.autolabel(chosenModel, study, sop, !keep);
      setLast({ ...result, kept: keep ? drafts.map((d) => d.id) : undefined });
      runs.reload();
      setDraftsKey((k) => k + 1);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="影像標註" subtitle={LABELING_SUBTITLE}>
        <LabelingNav />
      </PageHeader>
      <ApiErrorAlert error={models.error ?? summary.error} />
      {imageError ? (
        <Alert tone="error" title="無法載入影像">
          {imageError instanceof Error ? imageError.message : '影像服務沒有回應'}
        </Alert>
      ) : null}

      <fieldset className="lb-mode section" aria-label="送出方式">
        <legend>送出方式</legend>
        <label className="checkbox">
          <input type="radio" name="autolabel-mode" checked={mode === 'single'} onChange={() => setMode('single')} />
          單張
        </label>
        <label className="checkbox">
          <input type="radio" name="autolabel-mode" checked={mode === 'batch'} onChange={() => setMode('batch')} />
          批次（整個序列或指定範圍，背景逐張處理）
        </label>
      </fieldset>

      {mode === 'batch' ? (
        <AutoLabelBatchForm
          labeling={labeling}
          models={models.data ?? []}
          studies={summary.data?.studies ?? []}
          runs={runs.data ?? undefined}
          batches={batches.data ?? undefined}
          onCreated={(b) => {
            setActiveBatch(b.id);
            batches.reload();
          }}
        />
      ) : null}
      {activeBatch !== null ? (
        <ActiveBatch
          labeling={labeling}
          id={activeBatch}
          onOpen={setOpenBatch}
          onChange={() => {
            batches.reload();
            runs.reload();
          }}
        />
      ) : null}

      {mode === 'single' ? (
      <form className="ui-card lb-auto-form section" aria-label="送出自動影像標注" onSubmit={submit}>
        <h2 className="ui-card__title">送出自動影像標注</h2>
        <p className="text-muted">
          把影像送給自動影像標注服務，結果以「待確認」的草稿存回平台，並列入待處理清單。草稿要有人在標註工作台確認或修正後，才會用在訓練。
        </p>
        {error instanceof ApiError && error.status === 422 ? (
          // 服務拒絕或沒有結果（全是背景、切面不足、不是 3D 影像）：不是使用者填錯資料，換影像或模型即可。
          // 資料格式不允許時分段說明不允許什麼、為什麼、怎麼辦，技術代碼放最後
          <Alert tone="warning" title="這張影像沒有產生自動影像標注">
            <RejectionText text={error.message.replace(/^資料驗證失敗：/, '')} />
          </Alert>
        ) : (
          <ApiErrorAlert error={error} />
        )}
        <div className="form-grid">
          <div className="field">
            <label htmlFor="auto-model">模型</label>
            <select id="auto-model" className="select" value={chosenModel} onChange={(e) => setModel(e.target.value)} disabled={!models.data?.length}>
              {(models.data ?? []).map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name}（{KIND_LABELS[m.type]}：{m.labels.join('、')}）
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="auto-study">研究</label>
            <select id="auto-study" className="select" value={study} onChange={(e) => setStudyUid(e.target.value)}>
              {(summary.data?.studies ?? []).map((s) => (
                <option key={s.study_instance_uid} value={s.study_instance_uid}>
                  {s.accession_number || s.study_instance_uid}　{formatDate(s.study_date)}　{s.study_description}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="auto-series">序列</label>
            <select
              id="auto-series"
              className="select"
              value={seriesUid}
              disabled={seriesList.length < 2}
              onChange={(e) => {
                setSeriesUid(e.target.value);
                setSop(seriesList.find((x) => x.info.seriesInstanceUid === e.target.value)?.images[0]?.sopInstanceUid ?? '');
              }}
            >
              {seriesList.map(({ info, images: list }) => (
                <option key={info.seriesInstanceUid} value={info.seriesInstanceUid}>
                  {[info.modality, info.description].filter(Boolean).join(' ') || info.seriesInstanceUid}（{list.length} 張）
                  {seriesProblem(requirements, { modality: info.modality ?? '', images: list.length }) ? '（不適用）' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="auto-image">影像</label>
            <select id="auto-image" className="select" value={sop} onChange={(e) => setSop(e.target.value)} disabled={images.length === 0}>
              {images.map((i, n) => (
                <option key={i.sopInstanceUid} value={i.sopInstanceUid}>
                  第 {n + 1} 張
                </option>
              ))}
            </select>
          </div>
        </div>
        {drafts.length > 0 ? (
          <div data-testid="autolabel-existing">
            <Alert tone="warning" title={`這張影像已有 ${drafts.length} 筆同模型的待確認草稿 #${drafts.map((d) => d.id).join('、#')}`}>
              這些草稿還沒有人修改或確認。這次的結果要怎麼處理？
            </Alert>
            <fieldset className="field">
              <legend>舊草稿的處理方式</legend>
              <label className="checkbox">
                <input type="radio" name="autolabel-replace" checked={replace} onChange={() => setReplace(true)} />
                用這次結果取代（舊草稿標成「已取代」，不會刪除，之後可以在執行紀錄查看或還原）
              </label>
              <label className="checkbox">
                <input type="radio" name="autolabel-replace" checked={!replace} onChange={() => setReplace(false)} />
                保留舊草稿，另存一筆（兩筆都會留在待處理）
              </label>
            </fieldset>
          </div>
        ) : null}
        {problem ? (
          <Alert tone="warning" title="這個序列不能送出自動影像標注">
            <RejectionText text={problem.text} />
          </Alert>
        ) : null}
        <button type="submit" className="btn btn--primary" disabled={busy || !chosenModel || !sop || problem !== null}>
          {busy ? '標註中…' : '送出自動影像標注'}
        </button>
      </form>
      ) : null}

      {last ? (
        <div data-testid="autolabel-result">
          <Alert tone="success">
            自動影像標注完成：已存為{KIND_LABELS[last.annotation.kind]}標註 #{last.annotation.id}（耗時 {last.run.duration_ms} 毫秒）。
            {last.replaced_annotation_ids?.length
              ? `同一張影像、同一個模型先前還沒修改過的草稿 #${last.replaced_annotation_ids.join('、#')} 已標成「已取代」，可在下方執行紀錄查看或還原。`
              : null}
            {last.kept?.length ? `舊草稿 #${last.kept.join('、#')} 保留，和這次結果都在待處理清單。` : null}
            <Link to={`/labeling/studies/${last.annotation.study_instance_uid}?annotation=${last.annotation.id}`}>在標註工作台開啟編輯</Link>
          </Alert>
        </div>
      ) : null}

      <Card title="批次紀錄" flush className="lb-card-gap">
        <ApiErrorAlert error={batches.error} />
        {batches.data ? <BatchRecords batches={batches.data} onOpen={setOpenBatch} /> : null}
      </Card>

      <Card title="執行紀錄" flush className="lb-card-gap">
        <ApiErrorAlert error={runs.error} />
        {runs.data && runs.data.length === 0 ? (
          <p className="text-muted lb-card-note">還沒有自動影像標注紀錄。</p>
        ) : runs.data ? (
          <div className="table-wrap">
            <table aria-label="自動影像標注執行紀錄">
              <thead>
                <tr>
                  <th scope="col">編號</th>
                  <th scope="col">模型</th>
                  <th scope="col">種類</th>
                  <th scope="col">送出者</th>
                  <th scope="col">時間</th>
                  <th scope="col">耗時</th>
                  <th scope="col">取代</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {runRows.map((r) => (
                  <tr key={r.id} data-run={r.id}>
                    <th scope="row">#{r.id}</th>
                    <td>{r.model}</td>
                    <td>{KIND_LABELS[r.model_type]}</td>
                    <td>{r.created_by}</td>
                    <td>{formatTime(r.created_at)}</td>
                    <td>{r.duration_ms} 毫秒</td>
                    <td>
                      {(r.superseded_annotation_ids ?? []).map((id) => (
                        <button
                          key={id}
                          type="button"
                          className="btn btn--ghost btn--small"
                          onClick={() => setViewing(id)}
                          aria-label={`查看被取代的草稿 #${id}`}
                        >
                          取代 #{id}
                        </button>
                      ))}
                    </td>
                    <td>
                      {r.annotation_status === 'superseded' ? (
                        <>
                          <Badge tone="neutral">已取代</Badge>{' '}
                          <button
                            type="button"
                            className="btn btn--secondary btn--small"
                            onClick={() => setViewing(r.annotation_id)}
                            aria-label={`查看自動影像標注 #${r.id} 的結果`}
                          >
                            查看
                          </button>
                        </>
                      ) : r.annotation_status === null ? (
                        <span className="text-muted">結果已刪除</span>
                      ) : (
                        <Link
                          className="btn btn--secondary btn--small"
                          to={`/labeling/studies/${r.study_instance_uid}?annotation=${r.annotation_id}`}
                          aria-label={`開啟自動影像標注 #${r.id} 的結果`}
                        >
                          開啟編輯
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {runPager}
      </Card>
      {openBatch !== null ? (
        <BatchPanel
          labeling={labeling}
          id={openBatch}
          onClose={() => setOpenBatch(null)}
          onChange={() => {
            batches.reload();
            runs.reload();
          }}
        />
      ) : null}
      {viewing !== null ? (
        <DraftPanel
          labeling={labeling}
          id={viewing}
          onClose={() => setViewing(null)}
          onRestored={() => {
            runs.reload();
            setDraftsKey((k) => k + 1);
          }}
        />
      ) : null}
    </>
  );
}

/** 查看一筆自動影像標注草稿（多半是已取代的），可以還原成待確認 */
function DraftPanel({
  labeling,
  id,
  onClose,
  onRestored,
}: {
  labeling: LabelingApi;
  id: number;
  onClose: () => void;
  onRestored: () => void;
}) {
  const item = useResource(() => labeling.get(id), [labeling, id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [restored, setRestored] = useState<number[] | null>(null);
  const a = item.data;

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      const r = await labeling.restore(id);
      setRestored(r.other_draft_ids);
      item.reload();
      onRestored();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SlideOver
      open
      title={`自動影像標注草稿 #${id}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            關閉
          </button>
          {a?.status === 'superseded' ? (
            <button type="button" className="btn btn--primary" onClick={restore} disabled={busy}>
              {busy ? '還原中…' : '還原成待確認'}
            </button>
          ) : null}
        </>
      }
    >
      <ApiErrorAlert error={item.error ?? error} />
      {restored ? (
        <Alert tone="success" title={`草稿 #${id} 已還原成待確認`}>
          {restored.length
            ? `同一張影像、同一個模型另有待確認草稿 #${restored.join('、#')}，兩筆都在待處理清單，請確認其中一筆、刪除另一筆。`
            : '已回到待處理清單。'}
        </Alert>
      ) : null}
      {a ? (
        <dl className="lb-draft-info" aria-label={`草稿 #${id} 的內容`}>
          <dt>狀態</dt>
          <dd>
            {STATUS_LABELS[a.status ?? 'confirmed']}
            {a.status === 'superseded' && a.superseded_by ? `（由 #${a.superseded_by} 取代）` : null}
          </dd>
          <dt>種類</dt>
          <dd>{KIND_LABELS[a.kind]}</dd>
          <dt>內容</dt>
          <dd>{annotationLabels(a)}</dd>
          <dt>建立</dt>
          <dd>
            {a.created_by}・{formatTime(a.created_at)}
          </dd>
          {a.superseded_at ? (
            <>
              <dt>取代時間</dt>
              <dd>{formatTime(a.superseded_at)}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {a && a.status !== 'superseded' ? (
        <Link to={`/labeling/studies/${a.study_instance_uid}?annotation=${a.id}`}>在標註工作台開啟</Link>
      ) : null}
      {a?.status === 'superseded' ? (
        <p className="text-muted">
          已取代的草稿不會出現在待處理清單與標註工作台，也不會用在訓練。還原後會變回待確認。只有計畫主持人、管理者或當初執行的人可以還原。
        </p>
      ) : null}
    </SlideOver>
  );
}
