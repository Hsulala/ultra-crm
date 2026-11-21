// LINE 自助登記（訪客）：姓名＋手機。體驗課依「手機＋姓名」對到本人，會員身分則由櫃檯核對後連結。
import { HttpError } from '../lib/http.js';
import { linkRichMenu } from '../lib/line.js';
import { memberKind, richMenuIdForRole } from './people.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
export class ProfileError extends HttpError { constructor(msg, status = 400) { super(status, msg); } }

/** 手機只留數字；+886 / 886 開頭改成 0 開頭。不合格式回 null */
export function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('886')) d = `0${d.slice(3)}`;
  return /^09\d{8}$/.test(d) || /^0\d{8,9}$/.test(d) ? d : null;
}
const normName = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();

export async function registerProfile(db, { lineUserId, name, phone }) {
  const cleanName = String(name ?? '').trim();
  const cleanPhone = normalizePhone(phone);
  if (!cleanName || cleanName.length > 30) throw new ProfileError('請填寫姓名');
  if (!cleanPhone) throw new ProfileError('手機號碼格式不正確');
  const bound = await db.first('SELECT id FROM members WHERE line_user_id = ? UNION ALL SELECT id FROM venue_rental_coaches WHERE line_user_id = ?', lineUserId, lineUserId);
  if (bound) throw new ProfileError('這個 LINE 帳號已經綁定身分，不需要再登記');
  // 同一個 LINE 帳號重送＝更新資料；已被櫃檯核對連結的不能自己改（避免連結後改手機繞過核對）
  const existing = await db.first('SELECT * FROM line_profiles WHERE line_user_id = ?', lineUserId);
  if (existing?.member_id != null) throw new ProfileError('您的資料已由櫃檯核對，如需修改請洽櫃檯');
  if (existing) return db.first(`UPDATE line_profiles SET name = ?, phone = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`, cleanName, cleanPhone, existing.id);
  return db.first('INSERT INTO line_profiles (line_user_id, name, phone) VALUES (?, ?, ?) RETURNING *', lineUserId, cleanName, cleanPhone);
}

export const profileOf = (db, lineUserId) => db.first('SELECT * FROM line_profiles WHERE line_user_id = ?', lineUserId);
export const profileOut = (p) => ({ name: p.name, phone: p.phone, linked: p.member_id != null });

/** 手機＋姓名都相符的「有效」體驗課預約（今天起），給訪客的「我的預約」 */
export async function trialsForProfile(db, profile, today) {
  const rows = await db.all("SELECT t.*, c.name AS coach_name FROM trial_bookings t LEFT JOIN members c ON c.id = t.coach_id WHERE t.status = 'booked' AND t.slot_date >= ? AND t.customer_phone IS NOT NULL ORDER BY t.slot_date, t.slot_start_time", today);
  return rows.filter((t) => normalizePhone(t.customer_phone) === profile.phone && normName(t.customer_name) === normName(profile.name));
}

// ---- 後台 ----
export const pendingProfiles = (db) => db.all('SELECT * FROM line_profiles WHERE member_id IS NULL ORDER BY created_at DESC, id DESC');
/** 可被連結的會員：學員身分、啟用中、還沒綁 LINE */
export const linkableMembers = (db) => db.all("SELECT id, member_no, name FROM members WHERE is_active = 1 AND role = 'student' AND line_user_id IS NULL ORDER BY name, id");

export async function linkProfileToMember(db, env, { profileId, memberId }) {
  const profile = await db.first('SELECT * FROM line_profiles WHERE id = ?', profileId);
  if (!profile) throw new ProfileError('找不到這筆登記', 404);
  if (profile.member_id != null) throw new ProfileError('這筆登記已經連結過了');
  const member = await db.first('SELECT * FROM members WHERE id = ?', memberId);
  if (!member || !member.is_active) throw new ProfileError('找不到這位會員', 404);
  if (member.line_user_id) throw new ProfileError('這位會員已經綁定其他 LINE 帳號，請先解除綁定');
  if (member.role !== 'student') throw new ProfileError('只能連結學員／會員身分');
  try {
    await db.batch([
      db.prep(`UPDATE members SET line_user_id = ?, updated_at = ${NOW_SQL} WHERE id = ? AND line_user_id IS NULL`, [profile.line_user_id, member.id]),
      db.prep(`UPDATE line_profiles SET member_id = ?, linked_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`, [member.id, profile.id]),
    ]);
  } catch (error) {
    if (/UNIQUE constraint failed/.test(error.message)) throw new ProfileError('這個 LINE 帳號已經綁定過其他身分');
    throw error;
  }
  // 連結後選單換成他的身分版（學員版／會籍學員版…）
  const menu = await richMenuIdForRole(db, env, await memberKind(db, member.id), profile.line_user_id);
  if (menu) await linkRichMenu(env, profile.line_user_id, menu);
  return { member, profile };
}

export async function dismissProfile(db, profileId) {
  const meta = await db.run('DELETE FROM line_profiles WHERE id = ? AND member_id IS NULL', profileId);
  if (!meta.changes) throw new ProfileError('找不到這筆待核對登記', 404);
}
