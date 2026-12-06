// 自動影像分類標註（B-03）：把影像送給自動影像標注服務，結果回存後可到標註工作台開啟修正。
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ApiError } from '../../api/client';
import { Card, PageHeader } from '../../components/ui';
import { useLabelingApi, type LabelingApi } from './api';
import type { InstanceInfo, SeriesInfo } from './dicomweb';
import { formatDate } from './parts';
import { formatTime } from '../../components/format';
import { KIND_LABELS, type Annotation, type AutolabelRun } from './types';
import { LABELING_SUBTITLE, LabelingNav } from './LabelingNav';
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
  const [model, setModel] = useState('');
  const [studyUid, setStudyUid] = useState('');
  const [seriesList, setSeriesList] = useState<{ info: SeriesInfo; images: InstanceInfo[] }[]>([]);
  const [seriesUid, setSeriesUid] = useState('');
  const [sop, setSop] = useState('');
  const [imageError, setImageError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [last, setLast] = useState<{ run: AutolabelRun; annotation: Annotation; replaced_annotation_ids?: number[] } | null>(null);

  const study = studyUid || summary.data?.studies[0]?.study_instance_uid || '';
  const images = seriesList.find((x) => x.info.seriesInstanceUid === seriesUid)?.images ?? [];
  const chosenModel = model || models.data?.[0]?.name || '';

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

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!chosenModel || !study || !sop) return;
    setBusy(true);
    setError(null);
    setLast(null);
    try {
      setLast(await labeling.autolabel(chosenModel, study, sop));
      runs.reload();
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

      <form className="ui-card lb-auto-form section" aria-label="送出自動影像標注" onSubmit={submit}>
        <h2 className="ui-card__title">送出自動影像標注</h2>
        <p className="text-muted">
          把影像送給自動影像標注服務，結果以「待確認」的草稿存回平台，並列入待處理清單。草稿要有人在標註工作台確認或修正後，才會用在訓練。
        </p>
        {error instanceof ApiError && error.status === 422 ? (
          // 服務拒絕或沒有結果（全是背景、切面不足、不是 3D 影像）：不是使用者填錯資料，換影像或模型即可
          <Alert tone="warning" title="這張影像沒有產生自動影像標注">
            {error.message.replace(/^資料驗證失敗：/, '')}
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
        <button type="submit" className="btn btn--primary" disabled={busy || !chosenModel || !sop}>
          {busy ? '標註中…' : '送出自動影像標注'}
        </button>
      </form>

      {last ? (
        <div data-testid="autolabel-result">
          <Alert tone="success">
            自動影像標注完成：已存為{KIND_LABELS[last.annotation.kind]}標註 #{last.annotation.id}（耗時 {last.run.duration_ms} 毫秒）。
            {last.replaced_annotation_ids?.length
              ? `同一張影像、同一個模型先前還沒修改過的草稿 #${last.replaced_annotation_ids.join('、#')} 已由這次結果取代。`
              : null}
            <Link to={`/labeling/studies/${last.annotation.study_instance_uid}?annotation=${last.annotation.id}`}>在標註工作台開啟編輯</Link>
          </Alert>
        </div>
      ) : null}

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
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {runs.data.map((r) => (
                  <tr key={r.id} data-run={r.id}>
                    <th scope="row">#{r.id}</th>
                    <td>{r.model}</td>
                    <td>{KIND_LABELS[r.model_type]}</td>
                    <td>{r.created_by}</td>
                    <td>{formatTime(r.created_at)}</td>
                    <td>{r.duration_ms} 毫秒</td>
                    <td>
                      <Link
                        className="btn btn--secondary btn--small"
                        to={`/labeling/studies/${r.study_instance_uid}?annotation=${r.annotation_id}`}
                        aria-label={`開啟自動影像標注 #${r.id} 的結果`}
                      >
                        開啟編輯
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Card>
    </>
  );
}
