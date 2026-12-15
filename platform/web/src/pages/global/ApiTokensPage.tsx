import { tokenCode } from "../../api/tokenCode";
import { useState, type FormEvent } from "react";
import { ApiError } from "../../api/client";
import { useResource } from "../../api/useResource";
import { useMe, useSession } from "../../auth/SessionContext";
import { Alert, ApiErrorAlert } from "../../components/Alert";
import { CaCertDownload } from "../../components/CaCertDownload";
import { ProjectAccessInfo } from "../../components/ProjectAccessInfo";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { formatTime } from "../../components/format";
import {
  Badge,
  Card,
  CodeBlock,
  PageHeader,
  SegmentedTabs,
  tabPanelId,
  usePaged,
  type BadgeTone,
} from "../../components/ui";
import { platformEnv } from "../../runtimeConfig";
import "./global.css";

// 個人 API 存取權杖：使用者自己申請（綁定一個專案、選有效期限、預設唯讀），PI／Admin 管理。後端見 platform/api/app/api_tokens.py。

export type TokenStatus = "active" | "expired" | "disabled" | "revoked";
export type TokenScope = "read" | "full" | "invoke";

export interface ApiTokenRow {
  id: number;
  name: string;
  prefix: string;
  scope: TokenScope;
  user_id: number;
  username: string | null;
  /** 服務呼叫權杖（scope=invoke）不綁專案：null */
  project_id: number | null;
  project_name: string | null;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  disabled_at: string | null;
  disabled_by: string | null;
  disabled_reason: string | null;
  status: TokenStatus;
}

interface MyTokens {
  tokens: ApiTokenRow[];
  max_days: number;
  day_choices: number[];
  can_manage: boolean;
}

const STATUS: Record<TokenStatus, [string, BadgeTone]> = {
  active: ["使用中", "success"],
  expired: ["已過期", "neutral"],
  disabled: ["已停用", "warning"],
  revoked: ["已失效（移出專案）", "error"],
};

const SCOPE_LABEL: Record<TokenScope, string> = {
  read: "唯讀",
  full: "同我的角色",
  invoke: "服務呼叫",
};

function gatewayOrigin(): string {
  const base = platformEnv().VITE_API_BASE;
  return base && /^https?:\/\//.test(base)
    ? base.replace(/\/$/, "")
    : window.location.origin;
}

/** 模型推論（七-8）與 LLM 內部服務（八-8）的呼叫範例：任何有效權杖都能用，授權照帳號本人 */
export function serviceExample(origin: string, token = "<你的權杖>"): string {
  return [
    `export TOKEN=${token}`,
    "",
    "# 模型推論（REST）：<部署名稱> 見「模型部署」的呼叫說明",
    `curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\`,
    `  -d '{"rows": [{"欄位": "值"}]}' "${origin}/api/inference/<部署名稱>/predict"`,
    "",
    "# LLM 內部服務：<服務代號> 見「發布內部服務」的呼叫說明",
    `curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\`,
    `  -d '{"question": "你的問題"}' "${origin}/api/llm-services/<服務代號>/invoke"`,
  ].join("\n");
}

export function usageExample(
  origin: string,
  projectId: number | null,
  token = "<你的權杖>",
): string {
  if (projectId === null) return serviceExample(origin, token);
  return [
    `export TOKEN=${token}`,
    "",
    "# 列出專案的結構式資料集",
    `curl -H "Authorization: Bearer $TOKEN" "${origin}/api/projects/${projectId}/tabular/datasets"`,
    "",
    "# 讀取資料集內容（前 100 列）",
    `curl -H "Authorization: Bearer $TOKEN" "${origin}/api/projects/${projectId}/tabular/datasets/<資料集 id>/preview?limit=100"`,
  ].join("\n");
}

function StatusCell({ row }: { row: ApiTokenRow }) {
  const [label, tone] = STATUS[row.status];
  return (
    <>
      <Badge tone={tone}>{label}</Badge>
      {row.status === "disabled" && row.disabled_by && (
        <div className="text-muted">由 {row.disabled_by} 停用</div>
      )}
    </>
  );
}

function TokenActions({
  row,
  manager,
  onChanged,
}: {
  row: ApiTokenRow;
  manager: boolean;
  onChanged: () => void;
}) {
  const { api } = useSession();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const canEnable =
    row.status === "disabled" &&
    (manager || row.disabled_by === null || row.disabled_by === row.username);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gp-token-actions">
      {row.status === "active" && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={busy}
          aria-label={`停用權杖 ${row.name}`}
          onClick={() =>
            run(() =>
              api.patch(`/api/api-tokens/${row.id}`, { disabled: true }),
            )
          }
        >
          停用
        </button>
      )}
      {canEnable && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={busy}
          aria-label={`啟用權杖 ${row.name}`}
          onClick={() =>
            run(() =>
              api.patch(`/api/api-tokens/${row.id}`, { disabled: false }),
            )
          }
        >
          啟用
        </button>
      )}
      <button
        type="button"
        className="btn btn--danger btn--sm"
        disabled={busy}
        aria-label={`刪除權杖 ${row.name}`}
        onClick={() => setConfirm(true)}
      >
        刪除
      </button>
      {confirm && (
        <ConfirmDialog
          title={`刪除權杖「${row.name}」？`}
          confirmLabel="刪除"
          busy={busy}
          onCancel={() => setConfirm(false)}
          onConfirm={() =>
            run(() => api.delete(`/api/api-tokens/${row.id}`)).then(() =>
              setConfirm(false),
            )
          }
        >
          刪除後使用這張權杖的程式會立即無法呼叫，且不能復原。
        </ConfirmDialog>
      )}
      <ApiErrorAlert error={error} />
    </div>
  );
}

function TokenTable({
  rows,
  manager,
  label,
  onChanged,
}: {
  rows: ApiTokenRow[];
  manager: boolean;
  label: string;
  onChanged: () => void;
}) {
  // 權杖多時分頁顯示，不把頁面拉長
  const { rows: pageRows, pager } = usePaged(rows, { label: `${label}分頁` });
  if (rows.length === 0)
    return <p className="gp-pad text-muted">目前沒有權杖。</p>;
  return (
    <>
    <div className="table-wrap">
      <table aria-label={label}>
        <thead>
          <tr>
            {manager && <th scope="col">擁有人</th>}
            <th scope="col">名稱</th>
            <th scope="col">專案</th>
            <th scope="col">代號</th>
            <th scope="col">權限</th>
            <th scope="col">到期</th>
            <th scope="col">最後使用</th>
            <th scope="col">狀態</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {pageRows.map((r) => (
            <tr key={r.id}>
              {manager && <td>{r.username ?? "—"}</td>}
              <th scope="row">{r.name}</th>
              <td>
                {r.project_id === null
                  ? "不綁專案（服務呼叫）"
                  : (r.project_name ?? r.project_id)}
              </td>
              <td>
                <code>{tokenCode(r.prefix)}</code>
              </td>
              <td>{SCOPE_LABEL[r.scope]}</td>
              <td>{formatTime(r.expires_at)}</td>
              <td>
                {formatTime(r.last_used_at)}
                {r.last_used_ip && (
                  <div className="text-muted">{r.last_used_ip}</div>
                )}
              </td>
              <td>
                <StatusCell row={r} />
              </td>
              <td>
                <TokenActions row={r} manager={manager} onChanged={onChanged} />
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

function CreateForm({
  info,
  onCreated,
}: {
  info: MyTokens;
  onCreated: (raw: string, row: ApiTokenRow) => void;
}) {
  const me = useMe();
  const { api, project } = useSession();
  const [projectId, setProjectId] = useState<number>(
    project?.id ?? me.projects[0]?.id ?? 0,
  );
  const [name, setName] = useState("");
  const [days, setDays] = useState<number>(
    info.day_choices.includes(30) ? 30 : info.day_choices[0],
  );
  const noProject = me.projects.length === 0;
  const [scope, setScope] = useState<TokenScope>(noProject ? "invoke" : "read");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const fieldInvalid = (f: string) =>
    error instanceof ApiError && error.fieldErrors.some((e) => e.field === f)
      ? true
      : undefined;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const out = await api.post<{ token: string; api_token: ApiTokenRow }>(
        "/api/me/api-tokens",
        {
          project_id: scope === "invoke" ? null : projectId,
          name,
          days,
          scope,
        },
      );
      setName("");
      onCreated(out.token, out.api_token);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="gp-token-form"
      aria-label="申請新權杖"
      onSubmit={submit}
      noValidate
    >
      <ApiErrorAlert error={error} />
      {noProject && (
        <p className="field__hint">
          你尚未加入任何專案，只能申請「服務呼叫」權杖：呼叫已授權給你的模型推論與
          LLM 內部服務。
        </p>
      )}
      {scope !== "invoke" && (
        <div className="field">
          <label htmlFor="token-project">專案</label>
          <select
            id="token-project"
            className="input"
            value={projectId}
            onChange={(e) => setProjectId(Number(e.target.value))}
          >
            {me.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <p className="field__hint">
            專案 ID：{projectId}。權杖只能存取這個專案的資料；也可呼叫已授權給你的模型推論與 LLM
            內部服務。
          </p>
        </div>
      )}
      <div className="field">
        <label htmlFor="token-name">名稱（必填）</label>
        <input
          id="token-name"
          className="input"
          value={name}
          maxLength={64}
          placeholder="例如：每週統計腳本"
          onChange={(e) => setName(e.target.value)}
          aria-required="true"
          aria-invalid={fieldInvalid("name")}
        />
      </div>
      <div className="field">
        <label htmlFor="token-days">有效期限</label>
        <select
          id="token-days"
          className="input"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        >
          {info.day_choices.map((d) => (
            <option key={d} value={d}>
              {d} 天
            </option>
          ))}
        </select>
        <p className="field__hint">
          最長 {info.max_days} 天；到期後需重新申請。
        </p>
      </div>
      <fieldset className="field">
        <legend>權限範圍</legend>
        {!noProject && (
          <>
            <label className="checkbox">
              <input
                type="radio"
                name="token-scope"
                checked={scope === "read"}
                onChange={() => setScope("read")}
              />
              唯讀（只能讀取資料，建議）
            </label>
            <label className="checkbox">
              <input
                type="radio"
                name="token-scope"
                checked={scope === "full"}
                onChange={() => setScope("full")}
              />
              同我在專案的角色（可以寫入、執行）
            </label>
          </>
        )}
        <label className="checkbox">
          <input
            type="radio"
            name="token-scope"
            checked={scope === "invoke"}
            onChange={() => setScope("invoke")}
          />
          服務呼叫（不綁專案，只能呼叫已授權給我的模型推論與 LLM 內部服務）
        </label>
      </fieldset>
      <div>
        <button type="submit" className="btn btn--primary" disabled={busy}>
          產生權杖
        </button>
      </div>
    </form>
  );
}

function NewTokenNotice({
  raw,
  row,
  onClose,
}: {
  raw: string;
  row: ApiTokenRow;
  onClose: () => void;
}) {
  return (
    <section className="gp-token-new stack" aria-label="新權杖">
      <Alert tone="success" title="已產生權杖">
        「{row.name}」可用到 {formatTime(row.expires_at)}。
        <strong>這是唯一一次顯示完整權杖</strong>
        ，請現在複製並妥善保存，不要分享給別人。
      </Alert>
      <CodeBlock code={raw} title="你的權杖" lineNumbers={false} />
      <CodeBlock
        code={usageExample(gatewayOrigin(), row.project_id)}
        title="使用方式（經 Gateway 呼叫）"
      />
      {row.project_id !== null && (
        <CodeBlock
          code={serviceExample(gatewayOrigin())}
          title="呼叫模型推論與 LLM 內部服務（需已被授權）"
        />
      )}
      <div>
        <button type="button" className="btn btn--secondary" onClick={onClose}>
          我已複製，關閉
        </button>
      </div>
    </section>
  );
}

function MyTokensPanel({
  info,
  reload,
}: {
  info: MyTokens;
  reload: () => void;
}) {
  const [created, setCreated] = useState<{
    raw: string;
    row: ApiTokenRow;
  } | null>(null);
  const { project } = useSession();
  return (
    <div className="gp-tokens">
      {project && (
        <Card title={`目前專案：${project.name}`}>
          <ProjectAccessInfo projectId={project.id} />
        </Card>
      )}
      <Card title="申請新權杖">
        {created ? (
          <NewTokenNotice
            raw={created.raw}
            row={created.row}
            onClose={() => setCreated(null)}
          />
        ) : (
          <CreateForm
            info={info}
            onCreated={(raw, row) => {
              setCreated({ raw, row });
              reload();
            }}
          />
        )}
      </Card>
      <Card title="我的權杖" flush>
        <TokenTable
          rows={info.tokens}
          manager={false}
          label="我的權杖"
          onChanged={reload}
        />
      </Card>
      <CaCertDownload variant="card" />
    </div>
  );
}

function ManagePanel() {
  const me = useMe();
  const { api } = useSession();
  const isAdmin = me.account_type === "admin";
  const choices = isAdmin
    ? me.projects
    : me.projects.filter((p) => p.role === "principal_investigator");
  const [projectId, setProjectId] = useState<number | 0>(0);
  const list = useResource(
    () =>
      api.get<{ tokens: ApiTokenRow[] }>(
        `/api/api-tokens${projectId ? `?project_id=${projectId}` : ""}`,
      ),
    [projectId],
  );
  return (
    <Card
      title={isAdmin ? "全部專案的權杖" : "我主持的專案的權杖"}
      flush
      extra={
        <div className="field field--inline">
          <label htmlFor="manage-project">專案</label>
          <select
            id="manage-project"
            className="input"
            value={projectId}
            onChange={(e) => setProjectId(Number(e.target.value))}
          >
            <option value={0}>全部</option>
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      }
    >
      <p className="gp-pad text-muted">
        可以看到每張權杖屬於誰、最後使用的時間與來源；停用後立即失效，可再啟用；刪除不能復原。成員被移出專案時，他的權杖會自動失效。
      </p>
      <ApiErrorAlert error={list.error} />
      {list.data && (
        <TokenTable
          rows={list.data.tokens}
          manager
          label="專案權杖"
          onChanged={list.reload}
        />
      )}
    </Card>
  );
}

export function ApiTokensPage() {
  const { api } = useSession();
  const mine = useResource(() => api.get<MyTokens>("/api/me/api-tokens"));
  const [tab, setTab] = useState<"mine" | "manage">("mine");
  const canManage = mine.data?.can_manage ?? false;
  return (
    <>
      <PageHeader
        title="API 存取權杖"
        subtitle="讓你的程式（Python、R、curl）經 Gateway 取用專案資料。權杖等同你本人登入，權限不會超過你在專案的角色。"
      >
        {canManage && (
          <SegmentedTabs
            label="權杖分頁"
            idPrefix="tokens"
            value={tab}
            onChange={setTab}
            items={[
              { key: "mine", label: "我的權杖" },
              { key: "manage", label: "專案權杖管理" },
            ]}
          />
        )}
      </PageHeader>
      <ApiErrorAlert error={mine.error} />
      {mine.data && (
        <div
          role={canManage ? "tabpanel" : undefined}
          id={canManage ? tabPanelId("tokens", tab) : undefined}
        >
          {tab === "manage" && canManage ? (
            <ManagePanel />
          ) : (
            <MyTokensPanel info={mine.data} reload={mine.reload} />
          )}
        </div>
      )}
    </>
  );
}
