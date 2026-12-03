// 外部工具取得 Token 的步驟（B-07-6、B-06-5）。
// 預設用網頁申請的「API 存取權杖」；device-code（在瀏覽器以授權帳號登入一次）保留給不能用權杖的情境。
// 範例只有網址與公開的 client id，沒有密鑰。
import { platformEnv } from '../runtimeConfig';

export const TOKEN_CLIENT_ID = 'ai-platform-importer';

export function tokenSteps(authority: string): string {
  const oidc = `${authority.replace(/\/$/, '')}/protocol/openid-connect`;
  return [
    '# 1. 申請登入碼，用瀏覽器打開回應裡的 verification_uri_complete，以授權帳號登入',
    `curl -s -X POST "${oidc}/auth/device" -d "client_id=${TOKEN_CLIENT_ID}"`,
    '',
    '# 2. 登入後用回應裡的 device_code 換 Token，取出 access_token（有效 5 分鐘，過期重做）',
    `curl -s -X POST "${oidc}/token" \\`,
    '  -d "grant_type=urn:ietf:params:oauth:grant-type:device_code" \\',
    `  -d "client_id=${TOKEN_CLIENT_ID}" \\`,
    '  -d "device_code=<device_code>"',
    '',
    'export TOKEN=<access_token>',
  ].join('\n');
}

/**
 * 七-8、八-8「呼叫說明」：用網頁申請的「API 存取權杖」（fjp_）呼叫，不必在主機上走 device-code。
 * 授權照權杖擁有人本人（部署／服務的授權帳號），沒被授權的帳號仍會被拒絕。
 */
export function webTokenSteps(): string {
  return [
    '# 1. 以授權帳號登入平台 → 右上角帳號選單 →「API 存取權杖」→「申請新權杖」',
    '#    沒有加入任何專案的帳號，權限範圍選「服務呼叫」；已加入專案的帳號，任一張有效權杖都可以',
    '# 2. 按「產生權杖」，複製畫面上的權杖（只顯示一次）',
    'export TOKEN=<你的權杖（fjp_ 開頭）>',
  ].join('\n');
}

export function platformTokenSteps(): string {
  return webTokenSteps();
}

/** 進階：不用網頁權杖時，以 device-code 取得登入 Token（有效 5 分鐘） */
export function deviceCodeTokenSteps(): string {
  return tokenSteps(platformEnv().VITE_OIDC_AUTHORITY || 'http://localhost:8080/realms/ai-platform');
}

export function serviceCallExample(origin: string, endpoint: string): string {
  return [
    `curl -X POST "${origin}${endpoint}" \\`,
    '  -H "Authorization: Bearer $TOKEN" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"question": "請輸入問題"}'`,
  ].join('\n');
}
