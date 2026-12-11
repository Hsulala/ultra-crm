// 進館紀錄：會員卡 QR 掃碼、手動點名、到訪統計。一般會員只記錄、不扣堂數；
// 場租教練的學生（持電子票券）入場時由櫃檯掃卡，同一天第一次入場扣 1 張票。
import { HttpError } from '../lib/http.js';
import { signToken, verifyToken } from '../lib/token.js';
import { addDays, isoUtc, monthBounds, nowMs, nowUtc, taipeiParts, taipeiToday } from '../lib/time.js';
import { memberKind } from './people.js';
import { chargeVenueTicket, venueTicketSummary } from './signin.js';
import { currentLeave } from './leaves.js';

export const QR_PREFIX = 'UFC';
export const QR_TTL_SECONDS = 90; // 會員卡每 30 秒換一張新的；給掃碼多一點時間（手機時鐘、網路延遲）
const DUPLICATE_WINDOW_MS = 10 * 60_000; // 10 分鐘內同一個人再掃，不重複記錄

/** 會員卡上的 QR 內容：UFC:<會員 id>.<到期>.<簽章> */
export async function cardToken(env, memberId) {
  return `${QR_PREFIX}:${await signToken(env.SESSION_SECRET_KEY, 'card', memberId, QR_TTL_SECONDS)}`;
}

/** 掃到的內容 → 會員 id；不是本店會員卡、過期、被改過都丟出看得懂的錯誤 */
export async function memberIdFromCardToken(env, text) {
  const raw = String(text ?? '').trim();
  if (!raw.startsWith(`${QR_PREFIX}:`)) throw new HttpError(400, '這不是 Ultra 的會員卡 QR');
  const data = await verifyToken(env.SESSION_SECRET_KEY, 'card', raw.slice(QR_PREFIX.length + 1));
  if (data === null) throw new HttpError(400, 'QR 已失效，請會員重新開啟會員卡（截圖或舊畫面無法使用）');
  const id = Number(data);
  if (!Number.isInteger(id)) throw new HttpError(400, 'QR 內容不正確');
  return id;
}

export const membershipActive = (m, today) => !!m.membership_active_until && m.membership_active_until >= today && (!m.membership_start_date || m.membership_start_date <= today);

/** 某位會員的到訪統計（同一天來多次只算一天） */
export async function visitSummary(db, memberId, today = taipeiToday()) {
  const p = taipeiParts(nowMs());
  const [start, end] = monthBounds(p.year, p.month);
  const [last, month, todayRow, total] = await db.many([
    ['SELECT max(visit_date) AS d FROM checkins WHERE member_id = ? AND visit_date < ?', memberId, today],
    ['SELECT count(DISTINCT visit_date) AS n FROM checkins WHERE member_id = ? AND visit_date >= ? AND visit_date < ?', memberId, start, end],
    ['SELECT checked_in_at FROM checkins WHERE member_id = ? AND visit_date = ? ORDER BY id DESC LIMIT 1', memberId, today],
    ['SELECT count(DISTINCT visit_date) AS n FROM checkins WHERE member_id = ?', memberId],
  ]);
  return {
    last_visit: last[0]?.d ?? null, // 今天以前最近一次
    checked_in_today: todayRow.length > 0,
    month_visits: Number(month[0]?.n ?? 0),
    total_visits: Number(total[0]?.n ?? 0),
  };
}

/** 記一筆進館。10 分鐘內同一個人已經記過就回傳 duplicate，不重複寫。場租學生同一天第一次入場扣 1 張票 */
export async function recordCheckin(db, { memberId, method, adminId }) {
  const member = await db.first('SELECT * FROM members WHERE id = ? AND is_active = 1', memberId);
  if (!member) throw new HttpError(404, '找不到這位會員（可能已停用）');
  const today = taipeiToday();
  const venue = (await memberKind(db, memberId)) === 'venue_student';
  const recent = await db.first('SELECT id, checked_in_at FROM checkins WHERE member_id = ? AND checked_in_at >= ? ORDER BY id DESC LIMIT 1', memberId, isoUtc(new Date(nowMs() - DUPLICATE_WINDOW_MS)));
  // 先算「今天以前」的統計，這樣顯示的「上次來訪」不會是剛剛這一筆
  const before = await visitSummary(db, memberId, today);
  let duplicate = true;
  let charged = false;
  if (!recent) {
    const alreadyToday = venue ? (await venueTicketSummary(db, memberId, today)).used_today : false;
    const id = await db.insert('checkins', { member_id: memberId, checked_in_at: nowUtc(), visit_date: today, method, membership_ok: venue ? 1 : (membershipActive(member, today) ? 1 : 0), admin_user_id: adminId ?? null });
    duplicate = false;
    if (venue && !alreadyToday) {
      charged = (await chargeVenueTicket(db, { memberId, checkinId: id, today })).charged;
      if (!charged) await db.run('UPDATE checkins SET membership_ok = 0 WHERE id = ?', id); // 沒有票：照樣記錄，但標紅
    }
  }
  const after = await visitSummary(db, memberId, today);
  const until = member.membership_active_until ?? null;
  const out = {
    duplicate,
    member: { id: member.id, name: member.name, member_no: member.member_no, card_no: member.membership_card_no ?? null },
    membership: {
      active: membershipActive(member, today), until, start: member.membership_start_date ?? null,
      days_left: until ? Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000) : null,
    },
    last_visit: before.last_visit, month_visits: after.month_visits, total_visits: after.total_visits,
    ticket: null,
    leave: null,
  };
  // 請假中的會員來了：櫃台畫面提醒，可以直接幫他銷假（會籍迄日依實際天數重算）
  const leave = venue ? null : await currentLeave(db, memberId, today);
  if (leave) out.leave = { id: leave.id, start_date: leave.start_date, end_date: leave.end_date };
  if (venue) {
    const t = await venueTicketSummary(db, memberId, today);
    // ok：今天有票可用（今天已扣過，或還有剩餘的票）
    out.ticket = { charged, used_today: t.used_today, remaining: t.remaining, ok: t.used_today || t.remaining > 0 };
    out.membership.active = out.ticket.ok;
  }
  return out;
}

/** 今天的進館名單（新的在上） */
export const todayCheckins = (db, today = taipeiToday()) => db.all(
  `SELECT c.id, c.checked_in_at, c.method, c.membership_ok, c.contract_id, m.id AS member_id, m.name, m.member_no
   FROM checkins c JOIN members m ON m.id = c.member_id WHERE c.visit_date = ? ORDER BY c.id DESC`, today);

/** 久未到訪：會籍還有效、但 N 天以上沒來（或還沒有任何紀錄）的會員；請假中的不算 */
export async function lapsedMembers(db, days, today = taipeiToday()) {
  const rows = await db.all(
    `SELECT m.id, m.name, m.member_no, m.membership_active_until,
            (SELECT max(visit_date) FROM checkins c WHERE c.member_id = m.id) AS last_visit
     FROM members m
     WHERE m.is_active = 1 AND m.membership_active_until >= ? AND (m.membership_start_date IS NULL OR m.membership_start_date <= ?)
       AND NOT EXISTS (SELECT 1 FROM membership_leaves l WHERE l.member_id = m.id AND l.start_date <= ? AND l.end_date >= ?)
     ORDER BY m.name`, today, today, today, today);
  const cutoff = addDays(today, -days);
  const out = rows
    .filter((m) => m.last_visit === null || m.last_visit <= cutoff)
    .map((m) => ({ ...m, days_since: m.last_visit ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${m.last_visit}T00:00:00Z`)) / 86400000) : null }));
  // 有紀錄的（久到新）在前，完全沒紀錄的放後面
  out.sort((a, b) => (a.last_visit === null) - (b.last_visit === null) || (a.last_visit ?? '').localeCompare(b.last_visit ?? '') || a.name.localeCompare(b.name));
  return out;
}

export const trackingSince = async (db) => (await db.value('SELECT min(visit_date) FROM checkins')) ?? null;

/** 某位會員的到訪歷史（新的在上，每天一列） */
export const visitHistory = (db, memberId, limit = 60) => db.all(
  `SELECT visit_date, count(*) AS times, min(checked_in_at) AS first_at, max(membership_ok) AS ok FROM checkins WHERE member_id = ? GROUP BY visit_date ORDER BY visit_date DESC LIMIT ${Number(limit)}`, memberId);
