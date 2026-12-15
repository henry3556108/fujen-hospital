import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { platformEnv } from '../../runtimeConfig';
import { createDicomwebClient, type DicomwebClient, type InstanceInfo } from '../labeling/dicomweb';
import { Viewport, type Overlay } from '../labeling/Viewport';
import '../labeling/labeling.css';
import { ImagingNav } from './ImagingNav';
import type { FileView, MakesenseView, VolumeSlice, VolumeView } from './types';

const API_BASE: string = platformEnv().VITE_API_BASE ?? '';

function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 上一張／下一張與切面滑桿（NIfTI／ITK 與 makesense 共用）。 */
function SliceNav({ index, count, onChange, label }: { index: number; count: number; onChange: (i: number) => void; label: string }) {
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') onChange(Math.max(0, index - 1));
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') onChange(Math.min(count - 1, index + 1));
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [index, count, onChange]);
  return (
    <div className="file-viewer__nav">
      <button type="button" className="btn btn--small btn--secondary" disabled={index <= 0} onClick={() => onChange(index - 1)}>
        上一張
      </button>
      <span role="status">
        第 {index + 1} / {count} 張
      </span>
      <button type="button" className="btn btn--small btn--secondary" disabled={index >= count - 1} onClick={() => onChange(index + 1)}>
        下一張
      </button>
      {count > 1 && (
        <input
          type="range"
          aria-label={label}
          min={1}
          max={count}
          value={index + 1}
          onChange={(e) => onChange(Number(e.target.value) - 1)}
        />
      )}
    </div>
  );
}

function Legend({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <ul className="legend" aria-label="圖例">
      {names.map((n, i) => (
        <li key={n}>
          <span className={`legend__swatch legend__swatch--${(i % 6) + 1}`} aria-hidden="true" />
          {n}
        </li>
      ))}
    </ul>
  );
}

const labelName = (v: number) => `標註值 ${v}`;

/** NIfTI／ITK：API 把切面轉成 int16 與遮罩，交給標註工作台的 Viewport 畫（遮罩半透明疊上）。 */
function VolumeViewer({ view }: { view: VolumeView }) {
  const { api, project } = useSession();
  const [index, setIndex] = useState(Math.floor(view.slices / 2));
  const [labelId, setLabelId] = useState<number | null>(view.label_id);
  const [showLabels, setShowLabels] = useState(true);
  const base = `/api/projects/${project!.id}/imaging/files/${view.image.id}`;
  const slice = useResource(
    () => api.get<VolumeSlice>(`${base}/slices/${index}${labelId !== null ? `?label_id=${labelId}` : ''}`),
    [base, index, labelId],
  );
  // 換切面時先留著上一張，新的一到就換掉（不閃白）
  const loaded = slice.data;

  const pixels = useMemo(() => {
    if (!loaded) return null;
    const bytes = fromBase64(loaded.pixels);
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  }, [loaded]);
  const instance: InstanceInfo | null = useMemo(
    () =>
      loaded && {
        sopInstanceUid: `${view.image.id}:${loaded.index}`,
        seriesInstanceUid: String(view.image.id),
        instanceNumber: loaded.index + 1,
        modality: '',
        rows: view.rows,
        columns: view.columns,
        bitsAllocated: 16,
        pixelRepresentation: 1,
        samplesPerPixel: 1,
        photometric: 'MONOCHROME2',
        slope: loaded.slope,
        intercept: loaded.intercept,
        windowCenter: view.window.center,
        windowWidth: view.window.width,
      },
    [loaded, view],
  );
  // Viewport 只認 DICOMweb 介面；這裡直接交出已經取回的像素
  const client = useMemo<DicomwebClient | null>(
    () =>
      pixels && {
        series: async () => [],
        instances: async () => [],
        pixels: async () => pixels,
        thumbnail: async () => new Blob(),
      },
    [pixels],
  );
  const names = useMemo(() => (loaded?.label_values ?? []).map(labelName), [loaded]);
  const colorOf = useMemo(() => Object.fromEntries(names.map((n, i) => [n, i + 1])), [names]);
  const overlays: Overlay[] = useMemo(() => {
    if (!loaded?.mask || !showLabels) return [];
    return [
      {
        id: 'imported-label',
        shape: [view.rows, view.columns],
        mask: fromBase64(loaded.mask),
        labelNames: Object.fromEntries(loaded.label_values.map((v, i) => [labelName(v), i + 1])),
      },
    ];
  }, [loaded, showLabels, view]);

  return (
    <>
      <dl className="file-viewer__facts">
        <dt>影像</dt>
        <dd className="mono">{view.image.filename}</dd>
        <dt>尺寸</dt>
        <dd>
          {view.columns} × {view.rows}，共 {view.slices} 張切面
        </dd>
      </dl>
      <div className="file-viewer__controls">
        <label>
          疊上的標註{' '}
          <select value={labelId ?? ''} onChange={(e) => setLabelId(e.target.value ? Number(e.target.value) : null)}>
            <option value="">不疊標註</option>
            {view.labels.map((l) => (
              <option key={l.id} value={l.id}>
                {l.filename}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input type="checkbox" checked={showLabels} onChange={(e) => setShowLabels(e.target.checked)} disabled={labelId === null} /> 顯示標註
        </label>
      </div>
      {view.labels.length === 0 && <Alert tone="info">這張影像還沒有配對的標註，只顯示影像。</Alert>}
      <ApiErrorAlert error={slice.error} />
      {/* 切換切面放在影像上方：影像很高，放下面要捲動才按得到 */}
      <SliceNav index={index} count={view.slices} onChange={setIndex} label="切面" />
      <div className="viewport-grid viewport-grid--1x1">
        {client && instance ? (
          <Viewport
            dicomweb={client}
            studyUid={`file-${view.image.id}`}
            instance={instance}
            position={`${instance.instanceNumber} / ${view.slices}`}
            window={null}
            rotation={0}
            invert={false}
            overlays={overlays}
            colorOf={colorOf}
            active
            tool="none"
          />
        ) : (
          <p role="status">切面載入中…</p>
        )}
      </div>
      {labelId !== null && showLabels && <Legend names={names} />}
      {labelId !== null && loaded && loaded.label_values.length === 0 && <p className="text-muted">這個標註檔沒有任何非 0 的標註值。</p>}
    </>
  );
}

/** makesense：方框疊在配對的 DICOM 上；像素經專案範圍 DICOMweb 取得（Accession 清單限制相同）。 */
function MakesenseViewer({ view }: { view: MakesenseView }) {
  const { auth, project } = useSession();
  const getToken = useRef(async () => (await auth.getUser())?.accessToken ?? null);
  const dicomweb = useMemo(
    () => createDicomwebClient({ base: API_BASE, projectId: project!.id, getToken: getToken.current }),
    [project],
  );
  const [index, setIndex] = useState(() => Math.max(0, view.images.findIndex((i) => i.boxes.length > 0 && i.sop_instance_uid)));
  const [showLabels, setShowLabels] = useState(true);
  const item = view.images[index];
  const [instance, setInstance] = useState<InstanceInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInstance(null);
    setError(null);
    if (!item?.study_instance_uid || !item.series_instance_uid || !item.sop_instance_uid) return;
    dicomweb
      .instances(item.study_instance_uid, item.series_instance_uid)
      .then((list) => {
        if (cancelled) return;
        const hit = list.find((i) => i.sopInstanceUid === item.sop_instance_uid);
        if (hit) setInstance(hit);
        else setError('找不到影像');
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : '影像載入失敗'));
    return () => {
      cancelled = true;
    };
  }, [dicomweb, item]);

  const colorOf = useMemo(() => Object.fromEntries(view.categories.map((n, i) => [n, i + 1])), [view.categories]);
  const overlays: Overlay[] = useMemo(() => {
    if (!instance || !item || !showLabels) return [];
    return [
      {
        id: 'makesense',
        shape: [item.height || instance.rows, item.width || instance.columns],
        boxes: item.boxes.map((b) => ({ label: b.label, box: b.box })),
      },
    ];
  }, [instance, item, showLabels]);

  if (!item) return <Alert tone="info">這個 makesense 檔案沒有任何影像。</Alert>;
  return (
    <>
      <dl className="file-viewer__facts">
        <dt>影像</dt>
        <dd className="mono">{item.file_name}</dd>
        <dt>Accession Number</dt>
        <dd>{item.accession_number || '—'}</dd>
        <dt>這張的方框</dt>
        <dd>{item.boxes.length ? item.boxes.map((b) => b.label).join('、') : '沒有方框'}</dd>
      </dl>
      <div className="file-viewer__controls">
        <label>
          <input type="checkbox" checked={showLabels} onChange={(e) => setShowLabels(e.target.checked)} /> 顯示標註
        </label>
      </div>
      {item.note && <Alert tone="warning">{item.note}，無法顯示影像。</Alert>}
      {error && <Alert tone="error">無法顯示影像：{error}</Alert>}
      <SliceNav index={index} count={view.images.length} onChange={setIndex} label="影像" />
      <div className="viewport-grid viewport-grid--1x1">
        {instance && item.study_instance_uid ? (
          <Viewport
            dicomweb={dicomweb}
            studyUid={item.study_instance_uid}
            instance={instance}
            position={`${index + 1} / ${view.images.length}`}
            window={null}
            rotation={0}
            invert={false}
            overlays={overlays}
            colorOf={colorOf}
            active
            tool="none"
          />
        ) : (
          !item.note && !error && <p role="status">影像載入中…</p>
        )}
      </div>
      {showLabels && <Legend names={view.categories} />}
    </>
  );
}

/** 招標四-2／四-3：匯入的 NIfTI／ITK 影像逐切面檢視並疊上標註；makesense 方框疊在配對的 DICOM 上。 */
export function FileViewerPage() {
  const { api, project } = useSession();
  const { fileId } = useParams();
  const view = useResource(() => api.get<FileView>(`/api/projects/${project!.id}/imaging/files/${fileId}/view`), [project!.id, fileId]);
  return (
    <>
      <ImagingNav />
      <div className="page-head">
        <h2>檢視影像與標註</h2>
        <Link to="/data/imaging/files">← 回檔案與配對</Link>
      </div>
      {view.data && <p className="mono">{view.data.filename}</p>}
      <ApiErrorAlert error={view.error} />
      {view.loading && !view.data && <p role="status">載入中…</p>}
      {view.data?.format === 'makesense' && <MakesenseViewer key={view.data.id} view={view.data} />}
      {view.data && view.data.format !== 'makesense' && <VolumeViewer key={view.data.id} view={view.data} />}
    </>
  );
}
