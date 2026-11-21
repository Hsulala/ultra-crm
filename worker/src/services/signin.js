// 簽到與票券：所有「扣堂／退堂」都走這裡。
// 扣 1 堂 = contracts.used_sessions + 1，並在 contract_sessions 留一筆（第幾堂、哪一天、是哪次簽到或入場造成的）。
// 兩個動作放在同一批寫入：堂數用完時兩個都不會發生，不會出現「扣了沒紀錄」或「有紀錄沒扣」。
import { HttpError } from '../lib/http.js';
import { isUniqueError } from '../lib/db.js';
import { nowUtc, taipeiToday } from '../lib/time.js';
import { membersForContracts } from './contracts.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";

/** 扣 1 堂的兩個指令（沒有剩餘堂數時兩個都不會寫入）。依序跑在同一批 batch 裡 */
export function consumeStatements(db, { contractId, date, bookingId = null, checkinId = null }) {
  return [
    db.prep(`INSERT INTO contract_sessions (contract_id, session_no, session_date, booking_id, checkin_id)
      SELECT id, used_sessions + 1, ?, ?, ? FROM contracts WHERE id = ? AND used_sessions < total_sessions`, [date, bookingId, checkinId, contractId]),
    db.prep(`UPDATE contracts SET used_sessions = used_sessions + 1, updated_at = ${NOW_SQL} WHERE id = ? AND used_sessions < total_sessions`, [contractId]),
  ];
}

/** 把某次簽到（bookingId）或某次入場（checkinId）扣掉的堂數退回去；原本沒扣過就什麼都不做 */
export async function refundSession(db, { bookingId = null, checkinId = null }) {
  const row = bookingId != null
    ? await db.first('SELECT id, contract_id FROM contract_sessions WHERE booking_id = ? LIMIT 1', bookingId)
    : await db.first('SELECT id, contract_id FROM contract_sessions WHERE checkin_id = ? LIMIT 1', checkinId);
  if (!row) return false;
  await db.batch([
    db.prep('DELETE FROM contract_sessions WHERE id = ?', [row.id]),
    db.prep(`UPDATE contracts SET used_sessions = max(used_sessions - 1, 0), updated_at = ${NOW_SQL} WHERE id = ?`, [row.contract_id]),
  ]);
  return true;
}

// ---------- 教練簽到（一般教練的學生）----------
const SIGNIN_STATUSES = ['booked', 'completed', 'no_show'];

const bookingOut = (b, students) => ({
  booking_id: b.id, time: b.slot_start_time, area: b.area, status: b.status,
  contract_id: b.contract_id, contract_no: b.contract_no, student_names: (students.get(b.contract_id) ?? []).map((m) => m.name),
  remaining_sessions: b.total_sessions - b.used_sessions, total_sessions: b.total_sessions,
});

const bookingRow = (db, id) => db.first(
  `SELECT b.*, c.contract_no, c.total_sessions, c.used_sessions, c.status AS contract_status
   FROM bookings b JOIN contracts c ON c.id = b.contract_id WHERE b.id = ?`, id);

/** 教練某天的課（已取消的不列），含學員姓名與剩餘堂數 */
export async function signinList(db, coachId, date = taipeiToday()) {
  const rows = await db.all(
    `SELECT b.*, c.contract_no, c.total_sessions, c.used_sessions
     FROM bookings b JOIN contracts c ON c.id = b.contract_id
     WHERE b.coach_id = ? AND b.slot_date = ? AND b.status IN ('booked', 'completed', 'no_show')
     ORDER BY b.slot_start_time, b.id`, coachId, date);
  const students = await membersForContracts(db, [...new Set(rows.map((r) => r.contract_id))]);
  return rows.map((b) => bookingOut(b, students));
}

/**
 * 簽到：booked（未簽）／completed（已上課，扣 1 堂）／no_show（未到，不扣）。
 * 改回 booked 或改成 no_show 會把已扣的堂數退回去；同一狀態重複送出沒有影響。
 */
export async function setSignin(db, { coachId, bookingId, status }) {
  if (!SIGNIN_STATUSES.includes(status)) throw new HttpError(400, '狀態不正確');
  const b = await bookingRow(db, bookingId);
  if (!b) throw new HttpError(404, '找不到這筆預約');
  if (b.coach_id !== coachId) throw new HttpError(403, '只能幫自己的學生簽到');
  if (b.status === 'cancelled') throw new HttpError(400, '這堂預約已經取消');
  if (b.status !== status) {
   try {
    const signed = status === 'booked' ? [null, null] : [nowUtc(), coachId];
    const mark = db.prep(`UPDATE bookings SET status = ?, signed_at = ?, signed_by_id = ?, updated_at = ${NOW_SQL} WHERE id = ?`, [status, signed[0], signed[1], b.id]);
    if (status === 'completed') {
      if (b.contract_status === 'refunded') throw new HttpError(400, '這份合約已經退費，不能簽到');
      // 預約狀態只在「這一堂確實扣到了」時才改（用 contract_sessions 的紀錄當條件）
      const guarded = db.prep(`UPDATE bookings SET status = 'completed', signed_at = ?, signed_by_id = ?, updated_at = ${NOW_SQL}
        WHERE id = ? AND EXISTS (SELECT 1 FROM contract_sessions WHERE booking_id = ?)`, [signed[0], signed[1], b.id, b.id]);
      const res = await db.batch([...consumeStatements(db, { contractId: b.contract_id, date: b.slot_date, bookingId: b.id }), guarded]);
      if (!res[2].meta.changes) throw new HttpError(400, '這份合約已經沒有剩餘堂數，請通知櫃台');
    } else {
      if (b.status === 'completed') await refundSession(db, { bookingId: b.id });
      await mark.run();
    }
   } catch (error) {
    // 「未到」放出的時段被別人預約走了，再改回已簽／未簽就會撞到
    if (isUniqueError(error)) throw new HttpError(400, '這個時段已經有其他預約了，無法改回');
    throw error;
   }
  }
  const fresh = await bookingRow(db, b.id);
  return bookingOut(fresh, await membersForContracts(db, [fresh.contract_id]));
}

// ---------- 場租學生的票券（櫃檯掃會員卡時扣）----------
const VENUE_ACTIVE = `c.venue_coach_id IS NOT NULL AND c.status <> 'refunded' AND (c.expiry_date IS NULL OR c.expiry_date >= ?)`;

/** 場租學生目前的票券：剩幾張、今天是否已經扣過 */
export async function venueTicketSummary(db, memberId, today = taipeiToday()) {
  const [rem, used] = await db.many([
    [`SELECT coalesce(sum(c.total_sessions - c.used_sessions), 0) AS n FROM contracts c JOIN contract_members cm ON cm.contract_id = c.id
      WHERE cm.member_id = ? AND ${VENUE_ACTIVE} AND c.used_sessions < c.total_sessions`, memberId, today],
    ['SELECT id FROM checkins WHERE member_id = ? AND visit_date = ? AND contract_id IS NOT NULL LIMIT 1', memberId, today],
  ]);
  return { remaining: Number(rem[0]?.n ?? 0), used_today: used.length > 0 };
}

/** 入場扣 1 張票（用最早買的、還有剩的合約）。沒有票就不扣，回傳 charged:false */
export async function chargeVenueTicket(db, { memberId, checkinId, today = taipeiToday() }) {
  const c = await db.first(
    `SELECT c.id FROM contracts c JOIN contract_members cm ON cm.contract_id = c.id
     WHERE cm.member_id = ? AND ${VENUE_ACTIVE} AND c.used_sessions < c.total_sessions ORDER BY c.purchase_date, c.id LIMIT 1`, memberId, today);
  if (!c) return { charged: false };
  const res = await db.batch([
    ...consumeStatements(db, { contractId: c.id, date: today, checkinId }),
    db.prep('UPDATE checkins SET contract_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM contract_sessions WHERE checkin_id = ?)', [c.id, checkinId, checkinId]),
  ]);
  return { charged: res[2].meta.changes > 0, contract_id: c.id };
}

/** 某合約的上課日期（新的在上）；只給這份合約的學員看 */
export async function sessionsOfContract(db, contractId) {
  return db.all('SELECT session_no, session_date FROM contract_sessions WHERE contract_id = ? AND session_date IS NOT NULL ORDER BY session_date DESC, session_no DESC', contractId);
}
