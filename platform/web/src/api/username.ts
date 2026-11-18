// 帳號名稱規則：與 platform/api/app/admin_service.py 的 USERNAME_PATTERN、USERNAME_RULE 相同。
// Keycloak 以帳號名稱登入，會轉成小寫、拒絕中文等字元，所以新增前先在畫面上擋下並說明規則。
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const USERNAME_RULE =
  '帳號需為 3～64 個字元，只能使用英文小寫字母、數字、句點（.）、底線（_）與連字號（-），且以字母或數字開頭';

/** 不符合規則時回傳說明；空白交給「不可空白」處理 */
export function usernameProblem(username: string): string | null {
  if (!username) return null;
  return USERNAME_PATTERN.test(username) ? null : USERNAME_RULE;
}
