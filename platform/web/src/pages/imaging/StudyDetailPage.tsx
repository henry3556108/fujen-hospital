import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { formatDicomDate } from '../../components/format';
import { Icon } from '../../components/Icon';
import { DicomThumb, Pagination, SlideOver, Toast } from '../../components/ui';
import { useProjectAccess } from '../data/access';
import { ohifUrl } from '../labeling/api';
import { DeleteImagingDialog, deletedText } from './DeleteImagingDialog';
import type { DeleteTarget, SeriesInstances, SeriesSummary, Study } from './types';

/** 研究明細（影像清單的「檢視」）：研究資訊與各序列縮圖；不在專案內或不在檢查編號（Accession）清單內時 API 回 404。 */
export function StudyDetailPage() {
  const { api, project } = useSession();
  const pid = project!.id;
  const { studyUid = '' } = useParams();
  const study = useResource(
    () => api.get<Study>(`/api/projects/${pid}/imaging/studies/${encodeURIComponent(studyUid)}`),
    [pid, studyUid],
  );
  const s = study.data;
  const { can } = useProjectAccess();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<{ target: DeleteTarget; name: string } | null>(null);
  const [managing, setManaging] = useState<SeriesSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [panelKey, setPanelKey] = useState(0);
  const studyName = `檢查 ${s?.accession_number || studyUid}`;

  return (
    <>
      <p className="rd-crumbs">
        <Link to="/data/imaging">
          <Icon name="chevron-left" /> 回影像清單
        </Link>
      </p>
      <div className="rd-section-head">
        <h2>研究明細</h2>
        {studyUid && (
          <span className="rd-section-head__actions">
            {/* G3-05：OHIF 在同一分頁開啟，看完按瀏覽器「上一頁」回來 */}
            <a href={ohifUrl(pid, studyUid)} className="btn btn--secondary" title="在同一分頁用 OHIF 檢視器開啟；看完按瀏覽器的「上一頁」回到這裡">
              用 OHIF 檢視
            </a>
            <Link to={`/labeling/studies/${encodeURIComponent(studyUid)}`} className="btn btn--primary">
              開始標註
            </Link>
            {can('labeling') && s && (
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => setDeleting({ target: { study_instance_uid: studyUid }, name: studyName })}
              >
                刪除檢查
              </button>
            )}
          </span>
        )}
      </div>
      <ApiErrorAlert error={study.error} />
      {study.loading && !s && <p role="status">載入中…</p>}
      {s && !study.error && (
        <>
          <section className="card rd-study-head" aria-label="研究資訊">
            <DicomThumb
              projectId={pid}
              studyUid={s.study_instance_uid}
              seriesUid={s.series[0]?.series_instance_uid}
              alt={`${s.accession_number ?? s.study_instance_uid} 縮圖`}
              size={160}
            />
            <dl className="kv">
              <dt>檢查編號（Accession）</dt>
              <dd>{s.accession_number ?? '—'}</dd>
              <dt>Study Instance UID</dt>
              <dd className="mono">{s.study_instance_uid}</dd>
              <dt>Patient ID</dt>
              <dd>{s.patient_id ?? '—'}</dd>
              <dt>Patient&apos;s Sex</dt>
              <dd>{s.patient_sex ?? '—'}</dd>
              <dt>Study Date</dt>
              <dd>{formatDicomDate(s.study_date)}</dd>
              <dt>Study Description</dt>
              <dd>{s.study_description ?? '—'}</dd>
              <dt>Modality</dt>
              <dd>{s.modalities.join('、') || '—'}</dd>
              <dt>影像數</dt>
              <dd>{s.instances}</dd>
              <dt>DICOMweb 路徑</dt>
              <dd className="mono">
                /dicomweb/projects/{pid}/studies/{s.study_instance_uid}
              </dd>
            </dl>
          </section>
          <div className="table-wrap section">
            <table aria-label="序列列表">
              <thead>
                <tr>
                  <th scope="col">Series Description</th>
                  <th scope="col">預覽</th>
                  <th scope="col">Modality</th>
                  <th scope="col">Series Instance UID</th>
                  <th scope="col" className="num">
                    影像
                  </th>
                  {can('labeling') && <th scope="col">操作</th>}
                </tr>
              </thead>
              <tbody>
                {s.series.map((x) => (
                  <tr key={x.series_instance_uid}>
                    <th scope="row">{x.series_description ?? '—'}</th>
                    <td>
                      <DicomThumb
                        projectId={pid}
                        studyUid={s.study_instance_uid}
                        seriesUid={x.series_instance_uid}
                        alt={`${x.series_description ?? x.series_instance_uid} 縮圖`}
                      />
                    </td>
                    <td>{x.modality ?? '—'}</td>
                    <td className="mono">{x.series_instance_uid}</td>
                    <td className="num">{x.instances}</td>
                    {can('labeling') && (
                      <td>
                        <button
                          type="button"
                          className="btn btn--secondary btn--small"
                          aria-label={`管理影像 ${x.series_description || x.series_instance_uid}`}
                          onClick={() => setManaging(x)}
                        >
                          管理影像
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {managing && s && (
        <SeriesPanel
          key={panelKey}
          studyUid={s.study_instance_uid}
          series={managing}
          onClose={() => setManaging(null)}
          onDelete={(target, name) => setDeleting({ target, name })}
        />
      )}
      {deleting && (
        <DeleteImagingDialog
          target={deleting.target}
          name={deleting.name}
          onCancel={() => setDeleting(null)}
          onDone={(r) => {
            const text = deletedText(deleting.name, r);
            setDeleting(null);
            if (r.counts.studies > 0) {
              // 整個檢查都刪了：回影像清單，提示帶過去
              navigate('/data/imaging', { state: { deleted: text } });
              return;
            }
            if (r.counts.series > 0) setManaging(null);
            setNotice(text);
            study.reload();
            setPanelKey((k) => k + 1);
          }}
        />
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
    </>
  );
}

const INSTANCE_PAGE = 50;

/** 序列的影像清單（右側面板）：勾選要刪除的影像，或刪除整個序列。清單由 API 分頁。 */
function SeriesPanel({
  studyUid,
  series,
  onClose,
  onDelete,
}: {
  studyUid: string;
  series: SeriesSummary;
  onClose: () => void;
  onDelete: (target: DeleteTarget, name: string) => void;
}) {
  const { api, project } = useSession();
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(INSTANCE_PAGE);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const list = useResource(
    () =>
      api.get<SeriesInstances>(
        `/api/projects/${project!.id}/imaging/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(
          series.series_instance_uid,
        )}/instances?offset=${(page - 1) * size}&limit=${size}`,
      ),
    [project!.id, studyUid, series.series_instance_uid, page, size],
  );
  const seriesName = `序列 ${series.series_description || series.series_instance_uid}`;
  const toggle = (uid: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  const rows = list.data?.items ?? [];
  const allOnPage = rows.length > 0 && rows.every((r) => picked.has(r.sop_instance_uid));

  return (
    <SlideOver
      open
      title={`管理影像：${series.series_description || series.modality || series.series_instance_uid}`}
      width="40rem"
      onClose={onClose}
      dirty={picked.size > 0}
      dirtyMessage="已勾選的影像還沒刪除。"
      footer={
        <span className="rd-actions">
          <button
            type="button"
            className="btn btn--danger"
            disabled={picked.size === 0}
            onClick={() =>
              onDelete(
                { study_instance_uid: studyUid, series_instance_uid: series.series_instance_uid, sop_instance_uids: [...picked] },
                `${seriesName} 的 ${picked.size} 張影像`,
              )
            }
          >
            刪除選取的影像（{picked.size}）
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => onDelete({ study_instance_uid: studyUid, series_instance_uid: series.series_instance_uid }, seriesName)}
          >
            刪除整個序列
          </button>
        </span>
      }
    >
      <p className="text-muted">勾選要刪除的影像（可跨頁勾選），或直接刪除整個序列。刪除前會列出受影響的標註與訓練。</p>
      <ApiErrorAlert error={list.error} />
      {list.loading && !list.data && <p role="status">載入中…</p>}
      {list.data && (
        <>
          <div className="table-wrap">
            <table aria-label="序列影像列表">
              <thead>
                <tr>
                  <th scope="col">
                    <input
                      type="checkbox"
                      aria-label="勾選這一頁全部影像"
                      checked={allOnPage}
                      onChange={() =>
                        setPicked((prev) => {
                          const next = new Set(prev);
                          for (const r of rows) {
                            if (allOnPage) next.delete(r.sop_instance_uid);
                            else next.add(r.sop_instance_uid);
                          }
                          return next;
                        })
                      }
                    />
                  </th>
                  <th scope="col" className="num">
                    #
                  </th>
                  <th scope="col">來源路徑</th>
                  <th scope="col">SOP Instance UID</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.sop_instance_uid}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`勾選第 ${r.position} 張`}
                        checked={picked.has(r.sop_instance_uid)}
                        onChange={() => toggle(r.sop_instance_uid)}
                      />
                    </td>
                    <td className="num">{r.position}</td>
                    <td className="mono">{r.source_path || '—'}</td>
                    <td className="mono">{r.sop_instance_uid}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            label="序列影像分頁"
            page={page}
            pageSize={size}
            total={list.data.total}
            pageSizeOptions={[50, 100, 200]}
            onPageChange={setPage}
            onPageSizeChange={(n) => {
              setSize(n);
              setPage(1);
            }}
          />
        </>
      )}
    </SlideOver>
  );
}
