import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { useResource } from '../../api/useResource';
import { useMe, useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { Alert, Card, Icon, PageHeader } from '../../components/ui';
import { platformEnv } from '../../runtimeConfig';
import './manual.css';

/** GET /api/tools/manual（platform/api/app/routers/tools.py）：可下載的完整手冊與啟動程式 */
export interface ManualItem {
  id: string;
  title: string;
  description: string;
  group: string;
  filename: string;
  size: number;
  audience: 'all' | 'admin';
}

export interface ManualInfo {
  available: boolean;
  version?: string;
  items: ManualItem[];
}

const API_BASE: string = platformEnv().VITE_API_BASE ?? '';

export function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** 依 group 分組，保持 manual.json 的順序 */
export function groupItems(items: ManualItem[]): { group: string; items: ManualItem[] }[] {
  const out: { group: string; items: ManualItem[] }[] = [];
  for (const item of items) {
    const g = item.group || '其他';
    const found = out.find((x) => x.group === g);
    if (found) found.items.push(item);
    else out.push({ group: g, items: [item] });
  }
  return out;
}

const SECTIONS = [
  { id: 'start', title: '一、開始使用：開啟平台與登入' },
  { id: 'screen', title: '二、畫面介紹：專案、選單與帳號' },
  { id: 'roles', title: '三、角色與可以使用的功能' },
  { id: 'flow', title: '四、研究工作的主要流程' },
  { id: 'admin', title: '五、管理後台（系統管理者）' },
  { id: 'account', title: '六、個人設定：密碼與 API 存取權杖' },
  { id: 'faq', title: '七、常見問題' },
  { id: 'download', title: '八、下載完整手冊與院內電腦啟動程式' },
];

function Section({ id, children }: { id: string; children: ReactNode }) {
  const title = SECTIONS.find((s) => s.id === id)?.title;
  return (
    <div id={`manual-${id}`} className="manual-section">
      <Card title={title}>{children}</Card>
    </div>
  );
}

function Downloads() {
  const { api, auth } = useSession();
  const info = useResource(() => api.get<ManualInfo>('/api/tools/manual'), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function download(item: ManualItem) {
    setBusy(item.id);
    setError(null);
    try {
      const token = (await auth.getUser())?.accessToken;
      let res: Response;
      try {
        res = await fetch(new URL(`/api/tools/manual/${encodeURIComponent(item.id)}/download`, API_BASE || window.location.origin), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
      } catch {
        throw new ApiError(0, '無法連線到伺服器，請確認網路或稍後再試');
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
        throw new ApiError(res.status, typeof body?.detail === 'string' ? body.detail : `下載失敗（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      if (typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = item.filename;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  if (info.error) return <ApiErrorAlert error={info.error} />;
  if (!info.data) return <p className="text-muted">載入中…</p>;
  if (!info.data.available || info.data.items.length === 0) {
    return <Alert tone="info">這個環境還沒有放可下載的手冊檔案，請洽系統管理者。</Alert>;
  }
  return (
    <>
      {info.data.version && <p className="text-muted">手冊版本：{info.data.version}。檔案較大，下載需要一點時間。</p>}
      {error != null && <ApiErrorAlert error={error} />}
      {groupItems(info.data.items).map((g) => (
        <section key={g.group} className="manual-dl" aria-label={g.group}>
          <h3>{g.group}</h3>
          <ul className="manual-dl__list">
            {g.items.map((item) => (
              <li key={item.id} className="manual-dl__item">
                <span className="manual-dl__text">
                  <span className="manual-dl__title">
                    {item.title}
                    {item.audience === 'admin' && <span className="manual-dl__tag">管理者</span>}
                  </span>
                  {item.description && <span className="text-muted">{item.description}</span>}
                  <span className="text-muted manual-dl__meta">
                    {item.filename}・{sizeText(item.size)}
                  </span>
                </span>
                <button type="button" className="btn btn--secondary btn--small" disabled={busy !== null} onClick={() => void download(item)}>
                  <Icon name="download" /> {busy === item.id ? '下載中…' : '下載'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/** 首頁與左側選單的「使用手冊」：快速上手說明＋完整手冊下載（所有登入的帳號都看得到） */
export function ManualPage() {
  const me = useMe();
  const isAdmin = me.account_type === 'admin';
  return (
    <>
      <PageHeader title="使用手冊" subtitle="第一次使用請從第一節依序看；完整的逐步操作與截圖請下載第八節的完整手冊。" />

      <nav className="ui-card manual-toc" aria-label="手冊目錄">
        <ol>
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a href={`#manual-${s.id}`}>{s.title}</a>
            </li>
          ))}
        </ol>
      </nav>

      <Section id="start">
        <ol className="manual-steps">
          <li>
            用 <strong>Google Chrome</strong> 或 <strong>Microsoft Edge</strong> 開啟平台網址 <code>https://192.168.1.97</code>。院內電腦也可以用「院內電腦啟動程式」（第八節下載），點兩下就直接開到登入頁。
          </li>
          <li>按「前往登入」，在「使用者名稱或電子郵件」與「密碼」輸入自己的帳號密碼，按「登入」。</li>
          <li>登入後看到的功能由帳號在專案裡的角色決定（第三節）。用完請按右上角「登出」。</li>
        </ol>
        <Alert tone="info">
          第一次開啟若出現「你的連線不是私人連線」：這是因為平台使用院內自己的憑證。請改用院內電腦啟動程式開啟（會自動安裝院內 CA 憑證），或請資訊人員協助安裝。
        </Alert>
      </Section>

      <Section id="screen">
        <ul className="manual-list">
          <li>
            <strong>畫面頂端「目前專案」</strong>：切換要操作的專案。所有資料、標註、模型都屬於某個專案，只看得到自己加入的專案。
          </li>
          <li>
            <strong>左側選單</strong>：依你在這個專案的角色顯示可用的功能（數據管理、影像標註、建模管理、模型部署與推論服務、大型語言模型）。選單下方有「功能目錄」，列出所有可用功能與說明。
          </li>
          <li>
            <strong>專案首頁</strong>（左側「專案首頁」）：顯示專案進度（資料→標註→結果）、「可以做的事」，以及最上方建議的下一步按鈕，例如「繼續標註」。
          </li>
          <li>
            <strong>右上角帳號選單</strong>：顯示帳號與目前角色，可進入「個人帳號設定」（第六節）。
          </li>
        </ul>
      </Section>

      <Section id="roles">
        <p>每個人加入專案時會被指定一個角色，角色決定能使用哪些功能；計畫主持人或系統管理者可以再逐人調整。</p>
        <div className="manual-table-wrap">
          <table className="manual-table">
            <caption className="visually-hidden">角色與可以使用的功能</caption>
            <thead>
              <tr>
                <th scope="col">角色</th>
                <th scope="col">數據管理</th>
                <th scope="col">影像標註</th>
                <th scope="col">建模管理</th>
                <th scope="col">模型部署與推論</th>
                <th scope="col">大型語言模型</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['檢視者（Viewer）', 1, 0, 0, 1, 0],
                ['醫師（Medical Doctor）', 1, 1, 0, 1, 0],
                ['研究助理（Research Assistant）', 1, 1, 1, 1, 0],
                ['程式助理（Coder Assistant）', 1, 0, 1, 1, 1],
                ['計畫主持人（Principal Investigator）', 1, 1, 1, 1, 1],
              ].map(([role, ...cells]) => (
                <tr key={role as string}>
                  <th scope="row">{role}</th>
                  {cells.map((c, i) => (
                    <td key={i}>{c ? '✓' : '—'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-muted">
          系統管理者（Admin 帳號）負責帳號、專案、GPU／CPU 伺服器、監控與稽核，不需要加入專案就能管理（第五節）。看不到某個功能時，請洽計畫主持人或系統管理者調整權限。
        </p>
      </Section>

      <Section id="flow">
        <ol className="manual-steps">
          <li>
            <strong>數據管理</strong>：把影像（DICOM、NIfTI）與標註檔匯入專案，或上傳結構式資料（CSV）做統計、清洗與前處理。檔案很多時可下載「批次匯入程式」。
          </li>
          <li>
            <strong>影像標註</strong>：在「待處理」清單逐張判讀、標註（分類、分割、物件偵測），也可以用自動標註產生草稿後再確認修正。
          </li>
          <li>
            <strong>建模管理</strong>：選資料與訓練種類送出訓練，看訓練結果、比較並選定模型，也可以匯出模型與訓練程式。
          </li>
          <li>
            <strong>模型部署與推論服務</strong>：用訓練好的模型判讀新資料、部署成推論服務並設定誰可以使用，查看推論歷史紀錄與下載結果。
          </li>
          <li>
            <strong>大型語言模型</strong>：建立知識庫、管理 Prompt 樣板、在對話頁測試，滿意後發布成內部服務；另有工作流與 Wiki 知識庫。
          </li>
        </ol>
        <p className="text-muted">
          不確定下一步做什麼時，回到 <Link to="/">專案首頁</Link> 看最上方的建議按鈕。
        </p>
      </Section>

      <Section id="admin">
        {isAdmin ? (
          <>
            <ol className="manual-steps">
              <li>
                Admin 帳號在這個瀏覽器還沒選過專案時，登入後直接進入「管理後台」；選過專案後會回到上次的專案首頁，按左側選單下方「管理後台」即可進入。
              </li>
              <li>
                管理後台左側選單：Dashboard、帳號管理、專案管理、GPU／CPU 伺服器管理、系統監控、HL7 FHIR 醫療資料交換、DICOM 接收、院方介接、稽核與審核。
              </li>
              <li>左側選單最上方「返回研究區」回到專案。</li>
            </ol>
            <p>
              <Link to="/admin" className="btn btn--secondary btn--small">
                <Icon name="gear" /> 前往管理後台
              </Link>
            </p>
          </>
        ) : (
          <p className="text-muted">這一節是給系統管理者（Admin 帳號）的；你的帳號不需要使用管理後台。</p>
        )}
      </Section>

      <Section id="account">
        <ul className="manual-list">
          <li>
            <strong>修改密碼</strong>：右上角帳號選單 →「個人帳號設定」→「前往本系統帳號服務修改密碼」，在帳號服務頁輸入新密碼。
          </li>
          <li>
            <strong>API 存取權杖</strong>：需要用程式呼叫平台（例如推論服務、批次匯入）時，右上角帳號選單 →「API 存取權杖」→「申請新權杖」；完整權杖只在建立時顯示一次，請妥善保存，不要寄給別人。
          </li>
          <li>
            <strong>介面主題</strong>：在「個人帳號設定」可切換淺色／深色。
          </li>
        </ul>
        <p>
          <Link to="/account" className="btn btn--secondary btn--small">
            <Icon name="user" /> 前往個人帳號設定
          </Link>
        </p>
      </Section>

      <Section id="faq">
        <dl className="manual-faq">
          <dt>出現「你的連線不是私人連線」？</dt>
          <dd>平台使用院內 CA 憑證。用院內電腦啟動程式開啟，或請資訊人員安裝院內 CA 憑證後重新開啟瀏覽器。</dd>
          <dt>左側選單少了某個功能？</dt>
          <dd>功能依你在目前專案的角色顯示。先確認頂端「目前專案」是否正確，仍看不到請洽計畫主持人或系統管理者。</dd>
          <dt>修改密碼時出現「發生錯誤」？</dt>
          <dd>關閉帳號服務分頁，回到平台重新登入後再操作一次；仍有問題請洽系統管理者。</dd>
          <dt>連不上平台？</dt>
          <dd>確認電腦在院內網路，且能連到 192.168.1.97；院內電腦啟動程式會先檢查連線並提示。</dd>
        </dl>
      </Section>

      <Section id="download">
        <Downloads />
      </Section>
    </>
  );
}
