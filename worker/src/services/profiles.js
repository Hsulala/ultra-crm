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

export async function registerProfile(db, { lineUserId, name, phone, displayName = null, pictureUrl = null, memberHint = null }) {
  const cleanName = String(name ?? '').trim();
  const cleanPhone = normalizePhone(phone);
  const extra = [
    String(displayName ?? '').trim().slice(0, 60) || null,
    /^https:\/\/profile\.line-scdn\.net\//.test(pictureUrl ?? '') ? pictureUrl : null,
    String(memberHint ?? '').trim().slice(0, 30) || null,
  ];
  if (!cleanName || cleanName.length > 30) throw new ProfileError('請填寫姓名');
  if (!cleanPhone) throw new ProfileError('手機號碼格式不正確');
  const bound = await db.first('SELECT id FROM members WHERE line_user_id = ? UNION ALL SELECT id FROM venue_rental_coaches WHERE line_user_id = ?', lineUserId, lineUserId);
  if (bound) throw new ProfileError('這個 LINE 帳號已經綁定身分，不需要再登記');
  // 同一個 LINE 帳號重送＝更新資料；已被櫃檯核對連結的不能自己改（避免連結後改手機繞過核對）
  const existing = await db.first('SELECT * FROM line_profiles WHERE line_user_id = ?', lineUserId);
  if (existing?.member_id != null) throw new ProfileError('您的資料已由櫃檯核對，如需修改請洽櫃檯');
  if (existing) return db.first(`UPDATE line_profiles SET name = ?, phone = ?, display_name = ?, picture_url = ?, member_hint = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`, cleanName, cleanPhone, ...extra, existing.id);
  return db.first('INSERT INTO line_profiles (line_user_id, name, phone, display_name, picture_url, member_hint) VALUES (?, ?, ?, ?, ?, ?) RETURNING *', lineUserId, cleanName, cleanPhone, ...extra);
}

export const profileOf = (db, lineUserId) => db.first('SELECT * FROM line_profiles WHERE line_user_id = ?', lineUserId);
export const profileOut = (p) => ({ name: p.name, phone: p.phone, linked: p.member_id != null });

/** 手機＋姓名都相符的「有效」體驗課預約（今天起），給訪客的「我的預約」 */
export async function trialsForProfile(db, profile, today) {
  const rows = await db.all("SELECT t.*, c.name AS coach_name FROM trial_bookings t LEFT JOIN members c ON c.id = t.coach_id WHERE t.status = 'booked' AND t.slot_date >= ? AND t.customer_phone IS NOT NULL ORDER BY t.slot_date, t.slot_start_time", today);
  return rows.filter((t) => normalizePhone(t.customer_phone) === profile.phone && normName(t.customer_name) === normName(profile.name));
}

// ---- 後台／教練共用 ----
export const pendingProfiles = (db) => db.all('SELECT * FROM line_profiles WHERE member_id IS NULL ORDER BY created_at DESC, id DESC');
/** 可被連結的會員：學員身分、啟用中、還沒綁 LINE */
export const linkableMembers = (db) => db.all("SELECT id, member_no, name, membership_card_no FROM members WHERE is_active = 1 AND role = 'student' AND line_user_id IS NULL ORDER BY name, id");

const hintMatches = (profile, m) => {
  const h = normName(profile.member_hint);
  return !!h && (h === normName(m.member_no) || h === normName(m.membership_card_no));
};

/** 這筆登記最可能是哪位會員：同名者唯一就是他；同名有多位時，會員編號／卡號提示對得上的那位。回傳 { member|null, sameName } */
export function suggestMember(profile, linkable) {
  const same = linkable.filter((m) => normName(m.name) === normName(profile.name));
  const byHint = same.filter((m) => hintMatches(profile, m));
  const member = byHint.length === 1 ? byHint[0] : same.length === 1 ? same[0] : null;
  return { member, sameName: same.length, hintOk: byHint.length === 1 };
}

/** 後台清單用：每筆登記附上建議對象 */
export async function pendingWithSuggestions(db) {
  const pending = await pendingProfiles(db);
  if (!pending.length) return { pending: [], linkable: [] };
  const linkable = await linkableMembers(db);
  return { linkable, pending: pending.map((p) => { const s = suggestMember(p, linkable); return { ...p, suggested_id: s.member?.id ?? null, same_name: s.sameName, hint_ok: s.hintOk }; }) };
}

/** by: { adminId } 或 { coachId }；教練只能連結「有跟自己簽合約」的學員 */
export async function linkProfileToMember(db, env, { profileId, memberId, by = {} }) {
  const profile = await db.first('SELECT * FROM line_profiles WHERE id = ?', profileId);
  if (!profile) throw new ProfileError('找不到這筆登記', 404);
  if (profile.member_id != null) throw new ProfileError('這筆登記已經連結過了');
  const member = await db.first('SELECT * FROM members WHERE id = ?', memberId);
  if (!member || !member.is_active) throw new ProfileError('找不到這位會員', 404);
  if (member.line_user_id) throw new ProfileError('這位會員已經綁定其他 LINE 帳號，請先解除綁定');
  if (member.role !== 'student') throw new ProfileError('只能連結學員／會員身分');
  if (by.coachId != null && !await isCoachStudent(db, by.coachId, member.id)) throw new ProfileError('只能幫自己的學員綁定', 403);
  try {
    await db.batch([
      // 會員資料還沒有電話的話，順便帶入他登記時填的手機
      db.prep(`UPDATE members SET line_user_id = ?, phone = coalesce(phone, ?), updated_at = ${NOW_SQL} WHERE id = ? AND line_user_id IS NULL`, [profile.line_user_id, profile.phone ?? null, member.id]),
      db.prep(`UPDATE line_profiles SET member_id = ?, linked_at = ${NOW_SQL}, linked_by_admin_id = ?, linked_by_coach_id = ?, updated_at = ${NOW_SQL} WHERE id = ?`, [member.id, by.adminId ?? null, by.coachId ?? null, profile.id]),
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

/** 批次：每筆登記「建議對象」明確、且沒有兩筆登記搶同一位會員的，一次連結。其餘留給人工 */
export async function linkAllSuggested(db, env, { adminId }) {
  const { pending, linkable } = await pendingWithSuggestions(db);
  const claims = new Map();
  for (const p of pending) if (p.suggested_id != null) claims.set(p.suggested_id, (claims.get(p.suggested_id) ?? 0) + 1);
  let linked = 0;
  for (const p of pending) {
    if (p.suggested_id == null || claims.get(p.suggested_id) !== 1) continue;
    try { await linkProfileToMember(db, env, { profileId: p.id, memberId: p.suggested_id, by: { adminId } }); linked += 1; } catch { /* 單筆失敗留給人工 */ }
  }
  return { linked, left: pending.length - linked, linkable: linkable.length };
}

export async function dismissProfile(db, profileId) {
  const meta = await db.run('DELETE FROM line_profiles WHERE id = ? AND member_id IS NULL', profileId);
  if (!meta.changes) throw new ProfileError('找不到這筆待核對登記', 404);
}

// ---- 教練：幫自己的學員綁定 ----
export const isCoachStudent = async (db, coachId, memberId) =>
  !!await db.first('SELECT 1 AS ok FROM contract_members cm JOIN contracts c ON c.id = cm.contract_id WHERE c.coach_id = ? AND cm.member_id = ? LIMIT 1', coachId, memberId);

const maskPhone = (p) => `${p.slice(0, 4)}-***-${p.slice(-3)}`;

/** 教練名下「還沒綁 LINE」的學員；同名的待核對登記附在後面（手機遮罩，只顯示給教練辨認） */
export async function coachStudents(db, coachId) {
  const students = await db.all(`SELECT DISTINCT m.id, m.member_no, m.name, m.membership_card_no FROM members m
    JOIN contract_members cm ON cm.member_id = m.id JOIN contracts c ON c.id = cm.contract_id
    WHERE c.coach_id = ? AND m.is_active = 1 AND m.role = 'student' AND m.line_user_id IS NULL ORDER BY m.name, m.id`, coachId);
  if (!students.length) return [];
  const pending = await pendingProfiles(db);
  return students.map((m) => ({
    id: m.id, name: m.name, member_no: m.member_no,
    profiles: pending.filter((p) => normName(p.name) === normName(m.name)).map((p) => ({
      id: p.id, display_name: p.display_name, picture_url: p.picture_url, phone: maskPhone(p.phone), hint_ok: hintMatches(p, m), created_at: p.created_at,
    })),
  }));
}
