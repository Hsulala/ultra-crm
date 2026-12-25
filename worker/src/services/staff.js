// 後台帳號（員工）：LINE 登入綁定、改密碼、重設密碼、最近登入。
// LINE 登入沿用會員用的同一個 LIFF：LIFF 頁拿到 LINE ID Token → 後端驗證 → 找綁定這個 LINE 的後台帳號。
// 還沒綁定的 LINE 先記在登入工作階段裡（10 分鐘），員工輸入一次帳密後就綁上，之後直接用 LINE 登入。
import { HttpError } from '../lib/http.js';
import { hashPassword } from '../lib/auth.js';
import { isoUtc, nowMs } from '../lib/time.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
export const PENDING_TTL_MS = 10 * 60_000;
export const MIN_PASSWORD_LENGTH = 6;

/** 工作階段裡「已通過 LINE 驗證、等著綁定」的 LINE（過期或沒有就回 null） */
export function pendingLine(session) {
  const p = session?.line_pending;
  if (!p || typeof p.sub !== 'string' || !p.sub || typeof p.exp !== 'number' || p.exp < nowMs()) return null;
  return p;
}

export const pendingLineSession = (line) => ({ line_pending: { sub: line.sub, name: typeof line.name === 'string' ? line.name.slice(0, 60) : null, exp: nowMs() + PENDING_TTL_MS } });

export const findByLine = (db, lineUserId) => db.first('SELECT * FROM admin_users WHERE line_user_id = ? LIMIT 1', lineUserId);

/** 把 LINE 綁到後台帳號；同一個 LINE 已經綁在別的帳號就擋下來 */
export async function bindLine(db, userId, { sub, name }) {
  const other = await db.first('SELECT id, username FROM admin_users WHERE line_user_id = ? AND id <> ?', sub, userId);
  if (other) throw new HttpError(400, `這個 LINE 已經綁定後台帳號「${other.username}」，一個 LINE 只能綁一個帳號`);
  await db.run(`UPDATE admin_users SET line_user_id = ?, line_display_name = ?, line_bound_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`,
    sub, typeof name === 'string' ? name.slice(0, 60) : null, userId);
}

export async function unbindLine(db, userId) {
  const meta = await db.run(`UPDATE admin_users SET line_user_id = NULL, line_display_name = NULL, line_bound_at = NULL, updated_at = ${NOW_SQL} WHERE id = ?`, userId);
  if (!meta.changes) throw new HttpError(404, '找不到這個帳號');
}

export const markLogin = (db, userId) => db.run(`UPDATE admin_users SET last_login_at = ${NOW_SQL} WHERE id = ?`, userId);

/** 改密碼。記下時間，之前登入的裝置都要用新密碼重新登入（見 auth.js 的 currentAdmin） */
export async function setPassword(db, userId, password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) throw new HttpError(400, `密碼至少要 ${MIN_PASSWORD_LENGTH} 個字`);
  const hash = await hashPassword(password);
  const meta = await db.run(`UPDATE admin_users SET password_hash = ?, password_changed_at = ?, updated_at = ${NOW_SQL} WHERE id = ?`, hash, isoUtc(new Date()), userId);
  if (!meta.changes) throw new HttpError(404, '找不到這個帳號');
}

/** 頁面上顯示用的訊息（網址帶 ?msg=代碼，顯示一次） */
export const FLASH_MESSAGES = {
  line_bound: '已綁定 LINE，下次在登入頁按「用 LINE 登入」就可以直接進來。',
  line_taken: '登入成功，但這個 LINE 已經綁定其他後台帳號，所以沒有綁到這個帳號。',
  line_unbound: '已解除 LINE 登入。',
  password_changed: '密碼已更新。',
};
