// 會籍請假（出國工作、受傷不能運動等）：請假期間會籍暫停，會籍迄日順延「請假天數」。
// - 登記：會籍迄日 + 請假天數（含頭尾）。只能在目前這段會籍期間內請假，跟其他請假不能重疊。
// - 提前回來（銷假）：填回來的第一天，依實際請假天數重算，多延的天數從會籍迄日扣回；回來日不晚於開始日＝整筆取消。
// - 刪除（建錯）：順延的天數全部扣回。
// 會籍迄日在登記當下就延好，所以到期自動解除綁定、會員卡、續約都不用另外處理請假。
import { HttpError } from '../lib/http.js';
import { addDays, taipeiToday } from '../lib/time.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
export const LEAVE_REASONS = { abroad: '出國', injury: '受傷／生病', other: '其他' };
export const MAX_LEAVE_DAYS = 366;

export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

export const leavesOfMember = (db, memberId) =>
  db.all('SELECT * FROM membership_leaves WHERE member_id = ? ORDER BY start_date DESC, id DESC', memberId);

/** 今天正在請假的那一筆（沒有就 null） */
export const currentLeave = (db, memberId, today = taipeiToday()) =>
  db.first('SELECT * FROM membership_leaves WHERE member_id = ? AND start_date <= ? AND end_date >= ? ORDER BY start_date DESC LIMIT 1', memberId, today, today);

/** 多位會員今天是否請假中：Map(member_id → leave) */
export async function currentLeaves(db, memberIds, today = taipeiToday()) {
  const map = new Map();
  for (let i = 0; i < memberIds.length; i += 90) {
    const chunk = memberIds.slice(i, i + 90);
    if (!chunk.length) continue;
    const rows = await db.all(`SELECT * FROM membership_leaves WHERE start_date <= ? AND end_date >= ? AND member_id IN (${chunk.map(() => '?').join(',')})`, today, today, ...chunk);
    for (const r of rows) map.set(r.member_id, r);
  }
  return map;
}

export const leaveOut = (l, today = taipeiToday()) => ({
  id: l.id, member_id: l.member_id, start_date: l.start_date, end_date: l.end_date, planned_end_date: l.planned_end_date,
  reason: l.reason, reason_label: LEAVE_REASONS[l.reason] ?? l.reason, note: l.note, days: l.extended_days,
  ended_early: Boolean(l.ended_early_at), state: l.start_date > today ? 'upcoming' : (l.end_date >= today ? 'on_leave' : 'done'),
});

async function memberWithMembership(db, memberId) {
  const m = await db.first('SELECT * FROM members WHERE id = ?', memberId);
  if (!m || !m.is_active) throw new HttpError(404, '找不到這位會員');
  if (!m.membership_active_until) throw new HttpError(400, '這位會員沒有會籍，不需要請假（教練課合約沒有到期日，暫停約課就好）');
  return m;
}

// 會籍迄日有變動時（例如同時有人續約）就不寫入，請對方重新整理，避免天數算錯
const STALE = '會籍資料剛剛有變動，請重新整理頁面再試一次';

export async function createLeave(db, { memberId, startDate, endDate, reason, note = null, adminId = null }) {
  const m = await memberWithMembership(db, memberId);
  if (!(reason in LEAVE_REASONS)) throw new HttpError(400, '請假原因不正確');
  if (endDate < startDate) throw new HttpError(400, '結束日不能早於開始日');
  if (m.membership_start_date && startDate < m.membership_start_date) throw new HttpError(400, `會籍從 ${m.membership_start_date} 開始，請假不能早於這天`);
  if (startDate > m.membership_active_until) throw new HttpError(400, `會籍到 ${m.membership_active_until} 就結束了，請假要從這天（含）以前開始`);
  const days = daysBetween(startDate, endDate) + 1;
  if (days > MAX_LEAVE_DAYS) throw new HttpError(400, '一次請假最多一年');
  const overlap = await db.first('SELECT start_date, end_date FROM membership_leaves WHERE member_id = ? AND start_date <= ? AND end_date >= ?', memberId, endDate, startDate);
  if (overlap) throw new HttpError(400, `跟已登記的請假（${overlap.start_date}～${overlap.end_date}）重疊`);
  const until = m.membership_active_until;
  const newUntil = addDays(until, days);
  const res = await db.batch([
    db.prep(`INSERT INTO membership_leaves (member_id, start_date, end_date, planned_end_date, reason, note, extended_days, created_by_admin_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM members WHERE id = ? AND membership_active_until = ?)`,
    [memberId, startDate, endDate, endDate, reason, note || null, days, adminId, memberId, until]),
    db.prep(`UPDATE members SET membership_active_until = ?, updated_at = ${NOW_SQL} WHERE id = ? AND membership_active_until = ?`, [newUntil, memberId, until]),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, STALE);
  return { days, membership_active_until: newUntil };
}

async function leaveForChange(db, memberId, leaveId) {
  const leave = await db.first('SELECT * FROM membership_leaves WHERE id = ? AND member_id = ?', leaveId, memberId);
  if (!leave) throw new HttpError(404, '找不到這筆請假');
  const m = await memberWithMembership(db, memberId);
  // 之前會籍期間的請假（中間斷過、重新買過會籍）只留紀錄：現在的迄日跟那次順延已經沒有關係
  if (m.membership_start_date && leave.start_date < m.membership_start_date) throw new HttpError(400, '這筆請假是之前會籍期間的紀錄，只能保留，不能再修改');
  return { leave, m };
}

/** 刪除（建錯時用）：順延的天數全部扣回 */
export async function deleteLeave(db, { memberId, leaveId }) {
  const { leave, m } = await leaveForChange(db, memberId, leaveId);
  const until = m.membership_active_until;
  const newUntil = addDays(until, -leave.extended_days);
  const res = await db.batch([
    db.prep(`UPDATE members SET membership_active_until = ?, updated_at = ${NOW_SQL} WHERE id = ? AND membership_active_until = ?`, [newUntil, memberId, until]),
    // 上一行真的改到會籍迄日（＝現在是 newUntil）才刪，兩個動作一起成功或一起不做
    db.prep('DELETE FROM membership_leaves WHERE id = ? AND EXISTS (SELECT 1 FROM members WHERE id = ? AND membership_active_until = ?)', [leave.id, memberId, newUntil]),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, STALE);
  return { membership_active_until: newUntil, cancelled: true };
}

/** 銷假：returnDate＝回來上課的第一天。回來日不晚於開始日＝整筆取消 */
export async function endLeave(db, { memberId, leaveId, returnDate }) {
  const { leave, m } = await leaveForChange(db, memberId, leaveId);
  if (returnDate > leave.end_date) throw new HttpError(400, `這次請假原本就到 ${leave.end_date}，${addDays(leave.end_date, 1)} 起自動恢復，不用銷假`);
  if (returnDate <= leave.start_date) return deleteLeave(db, { memberId, leaveId });
  const newEnd = addDays(returnDate, -1);
  const newDays = daysBetween(leave.start_date, newEnd) + 1;
  const until = m.membership_active_until;
  const newUntil = addDays(until, -(leave.extended_days - newDays));
  const res = await db.batch([
    db.prep(`UPDATE members SET membership_active_until = ?, updated_at = ${NOW_SQL} WHERE id = ? AND membership_active_until = ?`, [newUntil, memberId, until]),
    db.prep(`UPDATE membership_leaves SET end_date = ?, extended_days = ?, ended_early_at = ${NOW_SQL}, updated_at = ${NOW_SQL}
      WHERE id = ? AND EXISTS (SELECT 1 FROM members WHERE id = ? AND membership_active_until = ?)`, [newEnd, newDays, leave.id, memberId, newUntil]),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, STALE);
  return { membership_active_until: newUntil, days: newDays, cancelled: false };
}
