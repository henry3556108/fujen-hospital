// 批次自動影像標注：依病歷號分組選研究（預設全選）、序列、範圍 → 背景逐張處理，畫面顯示進度、可取消；批次紀錄與每張結果。
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { Badge, SlideOver, usePaged } from '../../components/ui';
import { formatTime } from '../../components/format';
import type { LabelingApi } from './api';
import type { InstanceInfo, SeriesInfo } from './dicomweb';
import { formatDate } from './parts';
import { RejectionText, groupRejections, seriesProblem } from './rejection';
import {
  BATCH_ITEM_LABELS,
  BATCH_STATUS_LABELS,
  KIND_LABELS,
  STATUS_LABELS,
  type AutolabelBatch,
  type AutolabelModel,
  type AutolabelRun,
  type StudySummary,
} from './types';

const POLL_MS = 2000;
export const MAX_BATCH = 5000;
/** 同時讀取幾個研究的序列清單 */
const LOAD_CONCURRENCY = 4;

type SeriesEntry = { info: SeriesInfo; images: InstanceInfo[] };

/**
 * 預估時間（G3-10）。批次裡同一個序列只跑一次 3D 推論、每張再各自存成草稿，所以耗時≈序列數×每序列推論秒數＋張數×每張存檔秒數。
 * 原本沒有批次紀錄時用「每張 3 秒」，219 張（3 個序列）估成約 11 分鐘，實測約 20 秒。
 * - 有完成的批次：用實際每張平均（已含同序列共用推論的加速）。
 * - 沒有批次、有單張執行紀錄：單張執行＝跑一次整個序列的推論，平均耗時當「每序列秒數」。
 * - 都沒有：每序列 8 秒（正式機實測 5～7 秒）＋每張 0.05 秒。
 */
const DEFAULT_SECONDS_PER_SERIES = 8;
const SECONDS_PER_SAVED_IMAGE = 0.05;

export function estimateSeconds(
  count: number,
  runs: AutolabelRun[] | undefined,
  batches?: AutolabelBatch[],
  seriesCount = 1,
): number {
  const done = (batches ?? [])
    .filter((b) => b.finished_at && b.processed > 0)
    .slice(0, 10)
    .map((b) => (Date.parse(b.finished_at as string) - Date.parse(b.created_at)) / 1000 / b.processed)
    .filter((x) => Number.isFinite(x) && x > 0);
  if (done.length) return (count * done.reduce((a, b) => a + b, 0)) / done.length;
  const recent = (runs ?? []).slice(0, 20).filter((r) => r.duration_ms > 0);
  const perSeries = recent.length ? recent.reduce((s, r) => s + r.duration_ms, 0) / recent.length / 1000 : DEFAULT_SECONDS_PER_SERIES;
  return Math.max(1, seriesCount) * perSeries + count * SECONDS_PER_SAVED_IMAGE;
}

export function estimateText(count: number, runs: AutolabelRun[] | undefined, batches?: AutolabelBatch[], seriesCount = 1): string {
  const seconds = estimateSeconds(count, runs, batches, seriesCount);
  return seconds < 60 ? '不到 1 分鐘' : `約 ${Math.ceil(seconds / 60)} 分鐘`;
}

function studyName(s: StudySummary): string {
  return s.accession_number || s.study_instance_uid;
}

export type PatientGroup = { patientId: string; studies: StudySummary[] };

/** 依病歷號分組（病歷號排序，沒有病歷號的放最後）；組內依檢查日期排序 */
export function groupByPatient(studies: StudySummary[]): PatientGroup[] {
  const by = new Map<string, StudySummary[]>();
  for (const s of studies) {
    const key = s.patient_id || '';
    by.set(key, [...(by.get(key) ?? []), s]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([patientId, list]) => ({ patientId, studies: [...list].sort((a, b) => a.study_date.localeCompare(b.study_date)) }));
}

/** 一位病人的勾選框：全部研究都選＝勾、部分＝半勾、都沒選＝空 */
function PatientCheckbox({ group, chosen, onChange }: { group: PatientGroup; chosen: string[]; onChange: (next: string[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const uids = group.studies.map((s) => s.study_instance_uid);
  const picked = uids.filter((u) => chosen.includes(u)).length;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = picked > 0 && picked < uids.length;
  }, [picked, uids.length]);
  return (
    <label className="checkbox lb-batch-patient">
      <input
        ref={ref}
        type="checkbox"
        checked={picked === uids.length}
        onChange={(e) => onChange(e.target.checked ? [...new Set([...chosen, ...uids])] : chosen.filter((u) => !uids.includes(u)))}
      />
      <strong>病歷號 {group.patientId || '（無病歷號）'}</strong>
      <span className="text-muted">（{uids.length} 個研究）</span>
    </label>
  );
}

const active = (b: AutolabelBatch) => b.status === 'queued' || b.status === 'running';

export function AutoLabelBatchForm({
  labeling,
  models,
  studies,
  runs,
  batches,
  onCreated,
}: {
  labeling: LabelingApi;
  models: AutolabelModel[];
  studies: StudySummary[];
  runs: AutolabelRun[] | undefined;
  batches?: AutolabelBatch[];
  onCreated: (b: AutolabelBatch) => void;
}) {
  const [model, setModel] = useState('');
  // 預設全選；研究清單晚到時（第一次載入）也全選，使用者動過就不再自動改
  const [chosen, setChosenState] = useState<string[]>(() => studies.map((s) => s.study_instance_uid));
  const touched = useRef(false);
  const setChosen = (next: string[]) => {
    touched.current = true;
    setChosenState(next);
  };
  useEffect(() => {
    if (!touched.current) setChosenState(studies.map((s) => s.study_instance_uid));
  }, [studies]);
  const groups = useMemo(() => groupByPatient(studies), [studies]);
  const chosenPatients = groups.filter((g) => g.studies.some((s) => chosen.includes(s.study_instance_uid))).length;
  const [series, setSeries] = useState<Record<string, SeriesEntry[]>>({});
  const [seriesUid, setSeriesUid] = useState('');
  const [whole, setWhole] = useState(true);
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(1);
  const [replace, setReplace] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const chosenModel = model || models[0]?.name || '';
  const requirements = models.find((m) => m.name === chosenModel)?.requirements;

  // 載入選到的研究的序列與影像（快取）
  useEffect(() => {
    let cancelled = false;
    const missing = chosen.filter((uid) => !series[uid]);
    if (!missing.length) return;
    (async () => {
      const loaded: Record<string, SeriesEntry[]> = {};
      const queue = [...missing];
      const worker = async () => {
        for (let uid = queue.shift(); uid; uid = queue.shift()) {
          const list = await labeling.dicomweb.series(uid);
          loaded[uid] = await Promise.all(list.map(async (info) => ({ info, images: await labeling.dicomweb.instances(uid, info.seriesInstanceUid) })));
        }
      };
      await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, missing.length) }, worker));
      if (!cancelled) setSeries((prev) => ({ ...prev, ...loaded }));
    })().catch((e: unknown) => !cancelled && setLoadError(e));
    return () => {
      cancelled = true;
    };
  }, [labeling, chosen, series]);

  // 每個研究用哪個序列：只選一個研究時照「序列」選單；多個研究時各用張數最多的序列
  const largest = (uid: string) =>
    (series[uid] ?? []).reduce<SeriesEntry | undefined>((a, b) => (!a || b.images.length > a.images.length ? b : a), undefined);
  const single = chosen.length === 1 ? chosen[0] : '';
  const singleSeries = single ? series[single] ?? [] : [];
  const pickedSeries = (uid: string) =>
    uid === single && seriesUid ? singleSeries.find((s) => s.info.seriesInstanceUid === seriesUid) ?? largest(uid) : largest(uid);

  useEffect(() => {
    // 換研究時預設張數最多的序列、範圍為全部
    if (single) {
      const best = largest(single);
      setSeriesUid(best?.info.seriesInstanceUid ?? '');
      setTo(best?.images.length ?? 1);
      setFrom(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [single, series[single]?.length]);

  // 送出前檢查：3D 模型不收單張、切面不足、類型不符的序列；這些研究不送出，列出原因（API 也會再擋一次）
  const excluded = useMemo(() => {
    const out: { uid: string; name: string; code: string; short: string; text: string }[] = [];
    for (const uid of chosen) {
      const s = pickedSeries(uid);
      if (!s) continue;
      const p = seriesProblem(requirements, { modality: s.info.modality ?? '', images: s.images.length });
      const study = studies.find((x) => x.study_instance_uid === uid);
      if (p) out.push({ uid, name: study ? studyName(study) : uid, code: p.code, short: p.short, text: p.text });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen, series, seriesUid, studies, requirements]);
  const excludedUids = useMemo(() => new Set(excluded.map((x) => x.uid)), [excluded]);

  const items = useMemo(() => {
    const out: { study_instance_uid: string; sop_instance_uid: string; label: string }[] = [];
    for (const uid of chosen) {
      const s = pickedSeries(uid);
      if (!s || excludedUids.has(uid)) continue;
      const name = studyName(studies.find((x) => x.study_instance_uid === uid) ?? ({ study_instance_uid: uid } as StudySummary));
      s.images.forEach((img, n) => {
        const no = n + 1;
        if (!whole && (no < from || no > to)) return;
        out.push({ study_instance_uid: uid, sop_instance_uid: img.sopInstanceUid, label: `${name} 第 ${no} 張` });
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen, series, seriesUid, whole, from, to, studies, excludedUids]);

  /** 要處理的序列數：同一序列只跑一次推論，預估時間主要看它 */
  const itemSeries = useMemo(() => new Set(chosen.filter((uid) => items.some((i) => i.study_instance_uid === uid))).size, [chosen, items]);
  const loading = chosen.some((uid) => !series[uid]);
  const warnings = loading ? [] : excluded;
  const maxImages = single ? pickedSeries(single)?.images.length ?? 0 : 0;
  const rangeBad = !whole && (from < 1 || to < from);
  const tooMany = items.length > MAX_BATCH;
  const range = whole ? ' 全部' : ` 第 ${from}～${to} 張`;
  const scope =
    chosen.length > 3
      ? `${chosenPatients} 位病人、${chosen.length} 個研究${range}`
      : chosen
          .map((uid) => {
            const s = studies.find((x) => x.study_instance_uid === uid);
            return `${s ? studyName(s) : uid}${range}`;
          })
          .join('、');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!chosenModel || !items.length || tooMany || rangeBad) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await labeling.createBatch({ model: chosenModel, items, replace, scope }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="ui-card lb-auto-form section" aria-label="批次自動影像標注" onSubmit={submit}>
      <h2 className="ui-card__title">批次自動影像標注</h2>
      <p className="text-muted">
        預設選取全部病人的全部研究，取消勾選不要的即可；每個研究處理一個序列的全部切面或指定範圍。送出後由平台在背景逐張處理，可以離開這個頁面。每張結果都存成「待確認」的草稿；沒有偵測到任何類別的切面會略過並記下原因。
      </p>
      <ApiErrorAlert error={error ?? loadError} />
      <div className="form-grid">
        <div className="field">
          <label htmlFor="batch-model">模型</label>
          <select id="batch-model" className="select" value={chosenModel} onChange={(e) => setModel(e.target.value)} disabled={!models.length}>
            {models.map((m) => (
              <option key={m.name} value={m.name}>
                {m.name}（{KIND_LABELS[m.type]}：{m.labels.join('、')}）
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="batch-series">序列</label>
          <select
            id="batch-series"
            className="select"
            value={seriesUid}
            disabled={!single || singleSeries.length < 2}
            aria-describedby="batch-series-hint"
            onChange={(e) => {
              setSeriesUid(e.target.value);
              setTo(singleSeries.find((s) => s.info.seriesInstanceUid === e.target.value)?.images.length ?? 1);
              setFrom(1);
            }}
          >
            {singleSeries.map(({ info, images }) => (
              <option key={info.seriesInstanceUid} value={info.seriesInstanceUid}>
                {[info.modality, info.description].filter(Boolean).join(' ') || info.seriesInstanceUid}（{images.length} 張）
              </option>
            ))}
          </select>
          <span id="batch-series-hint" className="field__hint">
            {chosen.length > 1 ? '選了多個研究：每個研究各用張數最多的序列' : '預設張數最多的序列'}
          </span>
        </div>
      </div>
      <fieldset className="field">
        <legend>病人與研究（預設全選，取消勾選不要的）</legend>
        <div className="lb-batch-bar">
          <span data-testid="batch-chosen">
            已選 {chosenPatients}／{groups.length} 位病人、{chosen.length}／{studies.length} 個研究
          </span>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => setChosen(studies.map((s) => s.study_instance_uid))}>
            全選
          </button>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => setChosen([])}>
            全部取消
          </button>
        </div>
        <ul className="lb-batch-patients" aria-label="病人與研究">
          {groups.map((g) => (
            <li key={g.patientId || '-'}>
              <PatientCheckbox group={g} chosen={chosen} onChange={setChosen} />
              <div className="lb-batch-studies">
                {g.studies.map((s) => {
                  const n = series[s.study_instance_uid] ? largest(s.study_instance_uid)?.images.length ?? 0 : null;
                  return (
                    <label key={s.study_instance_uid} className="checkbox">
                      <input
                        type="checkbox"
                        checked={chosen.includes(s.study_instance_uid)}
                        onChange={(e) =>
                          setChosen(e.target.checked ? [...chosen, s.study_instance_uid] : chosen.filter((x) => x !== s.study_instance_uid))
                        }
                      />
                      {studyName(s)}　{formatDate(s.study_date)}　{s.study_description}
                      {n !== null ? <span className="text-muted">（{n} 張）</span> : null}
                    </label>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      </fieldset>
      <fieldset className="field">
        <legend>範圍</legend>
        <label className="checkbox">
          <input type="radio" name="batch-range" checked={whole} onChange={() => setWhole(true)} />
          序列的全部切面
        </label>
        <label className="checkbox">
          <input type="radio" name="batch-range" checked={!whole} onChange={() => setWhole(false)} />
          指定範圍：第
          <input
            aria-label="從第幾張"
            className="input lb-range-input"
            type="number"
            min={1}
            max={maxImages || undefined}
            value={from}
            disabled={whole}
            onChange={(e) => setFrom(Number(e.target.value))}
          />
          ～
          <input
            aria-label="到第幾張"
            className="input lb-range-input"
            type="number"
            min={1}
            max={maxImages || undefined}
            value={to}
            disabled={whole}
            onChange={(e) => setTo(Number(e.target.value))}
          />
          張
        </label>
      </fieldset>
      <label className="checkbox">
        <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
        同一張影像已有同模型、還沒修改過的草稿時，用這次結果取代（舊草稿標成「已取代」，可還原）
      </label>
      {rangeBad ? <Alert tone="warning">範圍不正確：起始張數要從 1 開始，且不能大於結束張數。</Alert> : null}
      {tooMany ? (
        <Alert tone="warning">
          這次選了 {items.length} 張，一次最多 {MAX_BATCH} 張，請縮小範圍或分批送出。
        </Alert>
      ) : null}
      {warnings.length ? (
        <Alert tone="warning" title={`${warnings.length} 個研究不適用自動影像標注，不會送出`}>
          {groupedTexts(warnings).map((text) => (
            <p key={text}>
              <RejectionText text={text} />
            </p>
          ))}
          <ul className="alert__list" aria-label="不適用自動影像標注的序列">
            {warnings.map((w) => (
              <li key={w.uid}>
                {w.name}：{w.short}
              </li>
            ))}
          </ul>
          {items.length === 0 ? <p>選到的研究都不適用，請改選有多張切面的 CT 研究，或改用人工標註。</p> : null}
        </Alert>
      ) : null}
      <p data-testid="batch-estimate" className="lb-batch-estimate">
        {loading ? '正在讀取影像清單…' : `將處理 ${items.length} 張（${itemSeries} 個序列），預估${estimateText(items.length, runs, batches, itemSeries)}`}
      </p>
      <button type="submit" className="btn btn--primary" disabled={busy || loading || !chosenModel || !items.length || tooMany || rangeBad}>
        {busy ? '送出中…' : `送出批次（${items.length} 張）`}
      </button>
    </form>
  );
}

export function BatchProgress({ b }: { b: AutolabelBatch }) {
  return (
    <div className="lb-batch-progress">
      <progress max={b.total} value={b.processed} aria-label={`批次 #${b.id} 進度`} />
      <span>
        已完成 {b.processed}／{b.total}（成功 {b.succeeded}、略過 {b.skipped}、失敗 {b.failed}）
      </span>
    </div>
  );
}

/** 進行中的批次：每 2 秒更新進度，可取消 */
export function ActiveBatch({ labeling, id, onChange, onOpen }: { labeling: LabelingApi; id: number; onChange: () => void; onOpen: (id: number) => void }) {
  const [b, setB] = useState<AutolabelBatch | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const next = await labeling.batch(id);
        if (stop) return;
        setB(next);
        if (active(next)) timer = setTimeout(tick, POLL_MS);
        else onChange();
      } catch (err) {
        if (!stop) setError(err);
      }
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labeling, id]);

  async function cancel() {
    setBusy(true);
    try {
      setB(await labeling.cancelBatch(id));
      onChange();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="batch-active" className="section">
      <ApiErrorAlert error={error} />
      {b ? (
        <Alert
          tone={b.status === 'done' ? 'success' : b.status === 'cancelled' ? 'warning' : 'info'}
          title={`批次 #${b.id}：${BATCH_STATUS_LABELS[b.status]}`}
        >
          <BatchProgress b={b} />
          <div className="row-actions">
            <button type="button" className="btn btn--secondary btn--small" onClick={() => onOpen(b.id)}>
              查看每張結果
            </button>
            {active(b) ? (
              <button type="button" className="btn btn--danger btn--small" onClick={cancel} disabled={busy}>
                {busy ? '取消中…' : '取消批次'}
              </button>
            ) : null}
          </div>
        </Alert>
      ) : null}
    </div>
  );
}

export function BatchRecords({ batches, onOpen }: { batches: AutolabelBatch[]; onOpen: (id: number) => void }) {
  // 後端一次回傳最近的批次（沒有分頁）：前端分頁
  const { rows, pager } = usePaged(batches, { label: '批次紀錄分頁' });
  if (!batches.length) return <p className="text-muted lb-card-note">還沒有批次紀錄。</p>;
  return (
    <>
    <div className="table-wrap">
      <table aria-label="批次自動影像標注紀錄">
        <thead>
          <tr>
            <th scope="col">批次</th>
            <th scope="col">時間</th>
            <th scope="col">送出者</th>
            <th scope="col">範圍</th>
            <th scope="col">模型</th>
            <th scope="col">狀態</th>
            <th scope="col">結果</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.id} data-batch={b.id}>
              <th scope="row">#{b.id}</th>
              <td>{formatTime(b.created_at)}</td>
              <td>{b.created_by}</td>
              <td>{b.scope || `${b.total} 張`}</td>
              <td>{b.model}</td>
              <td>
                <Badge tone={b.status === 'done' ? 'success' : b.status === 'cancelled' ? 'neutral' : 'info'}>{BATCH_STATUS_LABELS[b.status]}</Badge>
              </td>
              <td>
                {b.processed}／{b.total}（成功 {b.succeeded}、略過 {b.skipped}、失敗 {b.failed}）
              </td>
              <td>
                <button type="button" className="btn btn--secondary btn--small" onClick={() => onOpen(b.id)} aria-label={`查看批次 #${b.id} 的結果`}>
                  查看結果
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {pager}
    </>
  );
}

/** 一個批次的每張結果：成功的可開啟工作台、略過與失敗列出原因；待確認的可一次確認 */
export function BatchPanel({ labeling, id, onClose, onChange }: { labeling: LabelingApi; id: number; onClose: () => void; onChange: () => void }) {
  const detail = useResource(() => labeling.batch(id), [labeling, id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmed, setConfirmed] = useState<number | null>(null);
  const b = detail.data;
  const drafts = (b?.items ?? []).filter((i) => i.annotation_status === 'draft').length;
  // 同一種「資料格式不允許」只完整說明一次（整個序列被拒絕時每張原因都相同）
  const rejected = groupRejections((b?.items ?? []).map((i) => i.reason));
  // 每張結果可能上千筆：面板裡分頁
  const { rows: itemRows, pager } = usePaged(b?.items, { label: '每張結果分頁' });

  async function confirmAll() {
    setBusy(true);
    setError(null);
    try {
      const r = await labeling.confirmBatch(id);
      setConfirmed(r.confirmed.length);
      detail.reload();
      onChange();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SlideOver
      open
      title={`批次自動影像標注 #${id}`}
      onClose={onClose}
      footer={
        <>
          {/* 「全部確認」失敗的原因放在按鈕上面 */}
          {error ? <div className="lb-footer-error"><ApiErrorAlert error={error} /></div> : null}
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            關閉
          </button>
          {drafts > 0 ? (
            <button type="button" className="btn btn--primary" onClick={confirmAll} disabled={busy}>
              {busy ? '確認中…' : `全部確認（${drafts} 筆待確認）`}
            </button>
          ) : null}
        </>
      }
    >
      <ApiErrorAlert error={detail.error} />
      {confirmed !== null ? <Alert tone="success">已確認 {confirmed} 筆。確認後的標註才會用在訓練。</Alert> : null}
      {b ? (
        <>
          <p>
            {b.scope}・{b.model}・{BATCH_STATUS_LABELS[b.status]}
          </p>
          <BatchProgress b={b} />
          {drafts > 0 ? (
            <p className="text-muted">建議先在標註工作台抽看幾張，確認無誤再按「全部確認」。</p>
          ) : null}
          {rejected.map((g) => (
            <Alert key={g.text} tone="warning" title={`${g.count} 張因資料格式不允許而略過`}>
              <RejectionText text={g.text} />
            </Alert>
          ))}
          <div className="table-wrap">
            <table aria-label={`批次 #${id} 每張結果`}>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">影像</th>
                  <th scope="col">結果</th>
                  <th scope="col">說明</th>
                  <th scope="col">標註</th>
                </tr>
              </thead>
              <tbody>
                {itemRows.map((i) => (
                  <tr key={i.id} data-item={i.position}>
                    <th scope="row">{i.position}</th>
                    <td>{i.label || i.sop_instance_uid}</td>
                    <td>
                      <Badge tone={i.status === 'succeeded' ? 'success' : i.status === 'failed' ? 'error' : i.status === 'skipped' ? 'warning' : 'neutral'}>{BATCH_ITEM_LABELS[i.status]}</Badge>
                    </td>
                    <td>
                      <RejectionText text={i.reason} compact />
                    </td>
                    <td>
                      {i.annotation_id && i.annotation_status && i.annotation_status !== 'superseded' ? (
                        <Link to={`/labeling/studies/${i.study_instance_uid}?annotation=${i.annotation_id}`}>
                          #{i.annotation_id}（{STATUS_LABELS[i.annotation_status]}）
                        </Link>
                      ) : i.annotation_id ? (
                        `#${i.annotation_id}${i.annotation_status ? `（${STATUS_LABELS[i.annotation_status]}）` : '（已刪除）'}`
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pager}
        </>
      ) : null}
    </SlideOver>
  );
}

// 同一種原因只說明一次；同原因但各研究張數不同時，把「只有 N 張」換成通用說法，張數看下方清單
function groupedTexts(warnings: { code: string; text: string }[]): string[] {
  const by = new Map<string, Set<string>>();
  for (const w of warnings) (by.get(w.code) ?? by.set(w.code, new Set()).get(w.code)!).add(w.text);
  return [...by.values()].map((set) => {
    const [first] = set;
    return set.size === 1 ? first : first.replace(/只有\s*\d+\s*張(切面|影像)?/g, '張數不足');
  });
}
