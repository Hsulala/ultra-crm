// 會員詳細頁：櫃台接到詢問時一頁看完（會籍、請假、合約剩餘堂數、接下來的課、到訪、InBody、付款），
// 以及「續約追蹤」名單（會籍快到期／剛到期、合約快上完）。
import { addDays, taipeiToday } from '../lib/time.js';
import { MEMBER_KIND_SQL } from './people.js';
import { contractsForMember, membersForContracts } from './contracts.js';
import { contractBalances } from './revenue.js';
import { membershipActive, visitHistory, visitSummary } from './checkins.js';
import { currentLeaves, daysBetween, leaveOut, leavesOfMember } from './leaves.js';

export const KIND_LABELS = { student: '學員', membership: '會籍會員', venue_student: '場租學員', coach: '教練' };
const COURSE_LABELS = { strength: '重訓', pilates: '皮拉提斯' };
const CONTRACT_STATUS_LABELS = { active: '進行中', free: 'FREE', refunded: '已退費' };
export const RENEWAL_WINDOW_DAYS = 14;
export const LOW_SESSIONS = 2;

/** 營收「客人姓名」可能寫成「王小明」或「王小明（UF0001）」 */
const customerNames = (m) => [m.name, `${m.name}（${m.member_no}）`, `${m.name}(${m.member_no})`];

export async function memberProfile(db, memberId, today = taipeiToday()) {
  const member = await db.first(`SELECT m.*, (${MEMBER_KIND_SQL}) AS kind FROM members m WHERE m.id = ?`, memberId);
  if (!member) return null;
  const contracts = await contractsForMember(db, memberId);
  const ids = contracts.map((c) => c.id);
  const marks = ids.map(() => '?').join(',');
  const names = customerNames(member);
  const [leaves, balances, partners, coaches, venueCoaches, lastSessions, upcoming, visits, history, inbody, payments, profile] = await Promise.all([
    leavesOfMember(db, memberId),
    contractBalances(db, ids),
    membersForContracts(db, ids),
    db.all("SELECT id, name FROM members WHERE role = 'coach'"),
    db.all('SELECT id, name FROM venue_rental_coaches'),
    ids.length ? db.all(`SELECT contract_id, max(session_date) AS d FROM contract_sessions WHERE contract_id IN (${marks}) GROUP BY contract_id`, ...ids) : [],
    ids.length ? db.all(`SELECT b.*, coalesce(m.name, v.name) AS coach_name FROM bookings b LEFT JOIN members m ON m.id = b.coach_id LEFT JOIN venue_rental_coaches v ON v.id = b.venue_coach_id
      WHERE b.contract_id IN (${marks}) AND b.status = 'booked' AND b.slot_date >= ? ORDER BY b.slot_date, b.slot_start_time LIMIT 8`, ...ids, today) : [],
    visitSummary(db, memberId, today),
    visitHistory(db, memberId, 12),
    db.all('SELECT * FROM inbody_records WHERE member_id = ? ORDER BY measured_on DESC, id DESC LIMIT 3', memberId),
    db.all(`SELECT * FROM revenue_details WHERE ${ids.length ? `contract_id IN (${marks}) OR ` : ''}customer_name IN (?, ?, ?) ORDER BY entry_date DESC, id DESC LIMIT 30`, ...ids, ...names),
    db.first('SELECT display_name, picture_url, phone FROM line_profiles WHERE member_id = ? ORDER BY id DESC LIMIT 1', memberId),
  ]);
  const coachName = new Map(coaches.map((x) => [x.id, x.name]));
  const venueName = new Map(venueCoaches.map((x) => [x.id, x.name]));
  const last = new Map(lastSessions.map((r) => [r.contract_id, r.d]));
  const until = member.membership_active_until;
  const onLeave = leaves.find((l) => l.start_date <= today && l.end_date >= today) ?? null;
  // 頁面最上方的數字卡：進行中合約的剩餘堂數合計
  const open = contracts.filter((c) => c.status !== 'refunded' && c.total_sessions > c.used_sessions);
  return {
    summary: { sessions_left: open.reduce((n, c) => n + (c.total_sessions - c.used_sessions), 0), open_contracts: open.length },
    member: { ...member, kind_label: KIND_LABELS[member.kind] ?? '' },
    line_profile: profile,
    membership: until ? {
      start: member.membership_start_date, until, active: membershipActive(member, today), days_left: daysBetween(today, until),
      on_leave: onLeave ? leaveOut(onLeave, today) : null,
      leave_days_total: leaves.filter((l) => !member.membership_start_date || l.start_date >= member.membership_start_date).reduce((n, l) => n + l.extended_days, 0),
    } : null,
    leaves: leaves.map((l) => ({ ...leaveOut(l, today), editable: !member.membership_start_date || l.start_date >= member.membership_start_date })),
    contracts: contracts.map((c) => ({
      id: c.id, contract_no: c.contract_no, course_label: COURSE_LABELS[c.course_type] ?? c.course_type, status: c.status,
      status_label: c.status === 'active' && c.used_sessions >= c.total_sessions ? '已上完' : CONTRACT_STATUS_LABELS[c.status] ?? c.status,
      coach_name: c.coach_id != null ? coachName.get(c.coach_id) ?? '未知' : `${venueName.get(c.venue_coach_id) ?? '未知'}（場租）`,
      partner_names: (partners.get(c.id) ?? []).filter((x) => x.id !== memberId).map((x) => x.name).join('、'),
      used: c.used_sessions, total: c.total_sessions, remaining: c.total_sessions - c.used_sessions,
      purchase_date: c.purchase_date, expiry_date: c.expiry_date, last_session: last.get(c.id) ?? null, balance: balances.get(c.id) ?? null,
    })),
    upcoming: upcoming.map((b) => ({ date: b.slot_date, time: String(b.slot_start_time).slice(0, 5), coach_name: b.coach_name, course_label: COURSE_LABELS[b.area] ?? b.area })),
    visits: { ...visits, history },
    inbody,
    payments: payments.map((r) => ({ ...r, amount: Number(r.amount) })),
  };
}

/** 續約追蹤：會籍 N 天內到期或剛到期（還沒續）、教練課合約剩 2 堂以下或最近剛上完 */
export async function renewalWatch(db, today = taipeiToday()) {
  const from = addDays(today, -RENEWAL_WINDOW_DAYS);
  const to = addDays(today, RENEWAL_WINDOW_DAYS);
  const memberships = await db.all(`SELECT m.id, m.name, m.member_no, m.phone, m.line_user_id, m.membership_active_until AS until
    FROM members m WHERE m.is_active = 1 AND m.role = 'student' AND m.membership_active_until BETWEEN ? AND ? ORDER BY m.membership_active_until, m.name`, from, to);
  const leaves = await currentLeaves(db, memberships.map((m) => m.id), today);
  const contracts = await db.all(`SELECT c.*, (SELECT max(session_date) FROM contract_sessions s WHERE s.contract_id = c.id) AS last_session
    FROM contracts c WHERE c.status = 'active' AND c.coach_id IS NOT NULL AND c.total_sessions - c.used_sessions <= ?
    ORDER BY c.total_sessions - c.used_sessions, c.id DESC`, LOW_SESSIONS);
  // 已經上完的只列最近 N 天內上完的（很久以前上完的不用追）
  const low = contracts.filter((c) => c.used_sessions < c.total_sessions || (c.last_session && c.last_session >= from));
  const students = await membersForContracts(db, low.map((c) => c.id));
  const coachName = new Map((await db.all("SELECT id, name FROM members WHERE role = 'coach'")).map((x) => [x.id, x.name]));
  return {
    window_days: RENEWAL_WINDOW_DAYS,
    memberships: memberships.map((m) => ({ ...m, days_left: daysBetween(today, m.until), on_leave: leaves.has(m.id) })),
    contracts: low.map((c) => ({
      id: c.id, contract_no: c.contract_no, coach_name: coachName.get(c.coach_id) ?? '未知', course_label: COURSE_LABELS[c.course_type] ?? c.course_type,
      remaining: c.total_sessions - c.used_sessions, total: c.total_sessions, last_session: c.last_session,
      students: (students.get(c.id) ?? []).map((s) => ({ id: s.id, name: s.name })),
    })),
  };
}
