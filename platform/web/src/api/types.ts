// 與 platform/api 的回應形狀一致（app/routers/me.py、admin.py、permissions.py）。

export const PERMISSIONS = ['project', 'labeling', 'training', 'prediction', 'coding'] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = [
  'viewer',
  'medical_doctor',
  'research_assistant',
  'coder_assistant',
  'principal_investigator',
] as const;
export type Role = (typeof ROLES)[number];

export type AccountType = 'admin' | 'user';

export interface MeProject {
  id: number;
  name: string;
  role: Role | null;
  permissions: Permission[];
}

export interface Me {
  username: string;
  account_type: AccountType;
  projects: MeProject[];
  /** 可以使用「資訊人員工具」（批次匯入程式）：Admin，或在任一專案擔任資訊助理（舊後端沒有這個欄位，視為 Admin 才有） */
  it_tools?: boolean;
}

export interface Project {
  id: number;
  name: string;
  description: string;
  gpu_group: string | null;
}

export interface User {
  id: number;
  username: string;
  account_type: AccountType;
  /** 停用的帳號不能登入（舊後端沒有這個欄位，視為啟用） */
  enabled?: boolean;
}

export interface Membership {
  project_id: number;
  user_id: number;
  role: Role;
  permissions: Permission[];
}

// 角色預設權限，與 platform/api/app/permissions.py 相同（需與甲方確認）。
export const DEFAULT_ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  viewer: ['project', 'prediction'],
  medical_doctor: ['project', 'labeling', 'prediction'],
  research_assistant: ['project', 'labeling', 'training', 'prediction'],
  coder_assistant: ['project', 'training', 'coding', 'prediction'],
  principal_investigator: ['project', 'labeling', 'training', 'prediction', 'coding'],
};

export const PERMISSION_LABELS: Record<Permission, string> = {
  project: 'Project',
  labeling: 'Labeling',
  training: 'Training',
  prediction: 'Prediction',
  coding: 'Coding',
};

export const ROLE_LABELS: Record<Role, string> = {
  viewer: 'Viewer',
  medical_doctor: 'Medical Doctor',
  research_assistant: 'Research Assistant',
  coder_assistant: 'Coder Assistant',
  principal_investigator: 'Principal Investigator',
};

/** 頁首顯示的中文角色名稱（帳號管理頁仍用規格的英文名稱） */
export const ROLE_NAMES_ZH: Record<Role, string> = {
  viewer: '檢視者',
  medical_doctor: '醫師',
  research_assistant: '研究助理',
  coder_assistant: '程式開發助理',
  principal_investigator: '計畫主持人',
};

export const ACCOUNT_TYPE_NAMES_ZH: Record<AccountType, string> = {
  admin: '系統管理者',
  user: '一般使用者',
};

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  admin: 'Admin',
  user: 'User',
};

/** 標註群組（GET /api/admin/projects/{id}/labeling-groups） */
export interface LabelGroup {
  id: number;
  project_id: number;
  name: string;
  description: string;
  created_by: string;
  created_at: string;
  members: { user_id: number; username: string }[];
}

/** 專案成員（GET /api/admin/projects/{id}/members） */
export interface MemberRow {
  user_id: number;
  username: string;
  role: Role;
  permissions: Permission[];
  unknown_permissions?: string[];
}

/** Admin Dashboard（GET /api/admin/dashboard） */
export interface AdminDashboard {
  generated_at: string;
  accounts: { total: number; admin: number; user: number };
  projects: number;
  memberships: number;
  labeling_groups: number;
  labeling_group_members: number;
  tabular_datasets: number;
  imaging_studies: number;
  gpu_groups: number;
  jobs: {
    total: number;
    by_status: Record<string, number>;
    /** 失敗工作的處理狀態（2026-12-18；舊版 API 沒有） */
    failures?: {
      total: number;
      unacknowledged: number;
      demo_unacknowledged: number;
      acknowledged: number;
      by_reason: { code: string; title: string; count: number }[];
    };
  };
  per_project: {
    id: number;
    name: string;
    gpu_group: string | null;
    members: number;
    labeling_groups: number;
    tabular_datasets: number;
    imaging_studies: number;
    jobs: number;
  }[];
}

export const AUDIT_CATEGORIES = [
  'account',
  'role',
  'permission',
  'project',
  'dataset',
  'training',
  'inference',
  'llm',
  'data_exchange',
  'monitoring',
  'login',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  account: '帳號',
  role: '角色',
  permission: '權限',
  project: '專案',
  dataset: '資料集',
  training: '訓練',
  inference: '推論',
  llm: 'LLM',
  data_exchange: '資料交換',
  monitoring: '系統監控',
  login: '登入',
};

/** 稽核紀錄（GET /api/admin/audit） */
export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  category: string;
  action: string;
  target: string;
  result: string;
  source_ip: string | null;
  detail: Record<string, unknown>;
  /** 這筆紀錄所屬的專案（對象 project:{id}… 或內容的 project_id）；與帳號、登入等無關專案的紀錄為 null */
  project_id?: number | null;
  project_name?: string | null;
}

export interface AuditPage {
  total: number;
  page: number;
  page_size: number;
  items: AuditEntry[];
}
