// 場租教練在 LINE 自己約場地（跟會員、店內教練的約課分開）。兩種場地：
//   strength 一樓重訓區：客人不是會員，只留姓名／電話，同一時段全館最多 3 組（venue_bookings）
//   pilates  二樓皮拉提斯：用場租學生的票券（合約）約，跟店內課共用每時段 4 台，1對2 佔 2 台（bookings）
// 只回傳名額數字與自己的預約，看不到別的教練約了誰。
import { addDays, pad, taipeiParts, taipeiToday, nowMs } from '../lib/time.js';
import { BookingError, DAY_GRID_HOURS, PILATES_CAPACITY, VENUE_CAPACITY, cancelBooking, cancelVenueBooking, checkNotStarted, createBooking, createVenueBooking } from './bookings.js';
import { membersForContracts } from './contracts.js';

export const VENUE_AREAS = ['strength', 'pilates'];
export const MAX_DAYS_AHEAD = 90;

function checkArea(area) { if (!VENUE_AREAS.includes(area)) throw new BookingError('場地必須是重訓區或皮拉提斯'); }

/** 只能約班表上看得到的整點（08:00～21:00），不然後台總覽不會出現這筆 */
function checkSlot(slotDate, slotTime) {
  if (!DAY_GRID_HOURS.includes(slotTime)) throw new BookingError('只能約 08:00 到 21:00 的整點時段');
  checkNotStarted(slotDate, slotTime);
  if (slotDate > addDays(taipeiToday(), MAX_DAYS_AHEAD)) throw new BookingError(`最遠只能約 ${MAX_DAYS_AHEAD} 天內的時段`);
}

const started = (date, time) => {
  const { hour, minute } = taipeiParts(nowMs());
  const today = taipeiToday();
  return date < today || (date === today && time <= `${pad(hour)}:${pad(minute)}:00`);
};

/** 某天每個整點用掉幾個名額、還剩幾個、我自己約了幾組。已經開始的時段不列 */
export async function venueSlots(db, coachId, { date, area }) {
  checkArea(area);
  const capacity = area === 'pilates' ? PILATES_CAPACITY : VENUE_CAPACITY;
  const rows = area === 'pilates'
    ? await db.all(`SELECT t, sum(units) AS used, sum(mine) AS mine FROM (
        SELECT b.slot_start_time AS t, CASE WHEN (SELECT count(*) FROM contract_members cm WHERE cm.contract_id = b.contract_id) >= 2 THEN 2 ELSE 1 END AS units,
          CASE WHEN b.venue_coach_id = ?2 THEN 1 ELSE 0 END AS mine
        FROM bookings b WHERE b.area = 'pilates' AND b.slot_date = ?1 AND b.status IN ('booked', 'completed')
        UNION ALL SELECT slot_start_time, 1, 0 FROM trial_bookings WHERE area = 'pilates' AND slot_date = ?1 AND status = 'booked') GROUP BY t`, date, coachId)
    : await db.all("SELECT slot_start_time AS t, count(*) AS used, sum(CASE WHEN venue_coach_id = ?2 THEN 1 ELSE 0 END) AS mine FROM venue_bookings WHERE slot_date = ?1 AND status = 'booked' GROUP BY slot_start_time", date, coachId);
  const by = new Map(rows.map((r) => [r.t, r]));
  const tooFar = date > addDays(taipeiToday(), MAX_DAYS_AHEAD);
  const slots = DAY_GRID_HOURS.filter((t) => !tooFar && !started(date, t)).map((t) => {
    const used = Number(by.get(t)?.used ?? 0);
    return { time: t.slice(0, 5), used, left: Math.max(capacity - used, 0), mine: Number(by.get(t)?.mine ?? 0) };
  });
  return { date, area, capacity, slots };
}

// 可以約的票券：自己的、沒退費、沒到期、還有剩
const USABLE = "venue_coach_id = ? AND course_type = 'pilates' AND status IN ('active', 'free') AND total_sessions > used_sessions AND (expiry_date IS NULL OR expiry_date >= ?)";

export async function venueContracts(db, coachId) {
  const today = taipeiToday();
  const rows = await db.all(`SELECT contracts.*, (SELECT count(*) FROM bookings b WHERE b.contract_id = contracts.id AND b.status = 'booked' AND b.slot_date >= ?) AS upcoming
    FROM contracts WHERE ${USABLE} ORDER BY purchase_date DESC, id DESC`, today, coachId, today);
  const members = await membersForContracts(db, rows.map((r) => r.id));
  return rows.map((x) => {
    const names = (members.get(x.id) ?? []).map((m) => m.name);
    return { contract_id: x.id, contract_no: x.contract_no, student_names: names, units: names.length >= 2 ? 2 : 1, remaining: x.total_sessions - x.used_sessions, upcoming: Number(x.upcoming), expiry_date: x.expiry_date };
  });
}

/** 今天起的預約，兩種場地合在一起照時間排 */
export async function venueBookingsOf(db, coachId) {
  const today = taipeiToday();
  const [gym, pilates] = await db.many([
    ["SELECT * FROM venue_bookings WHERE venue_coach_id = ? AND status = 'booked' AND slot_date >= ?", coachId, today],
    ["SELECT * FROM bookings WHERE venue_coach_id = ? AND status = 'booked' AND slot_date >= ?", coachId, today],
  ]);
  const members = await membersForContracts(db, [...new Set(pilates.map((b) => b.contract_id))]);
  const out = (b, area, names, size) => ({ id: b.id, area, customer_names: names, party_size: size, slot_date: b.slot_date, slot_start_time: b.slot_start_time, can_cancel: !started(b.slot_date, b.slot_start_time) });
  return [
    ...gym.map((b) => out(b, 'strength', [b.customer_name], b.party_size)),
    ...pilates.map((b) => { const n = (members.get(b.contract_id) ?? []).map((m) => m.name); return out(b, 'pilates', n, n.length >= 2 ? 2 : 1); }),
  ].sort((a, b) => (a.slot_date + a.slot_start_time).localeCompare(b.slot_date + b.slot_start_time));
}

export async function bookGym(db, coachId, p) {
  checkSlot(p.slot_date, p.slot_start_time);
  const name = p.customer_name.trim().slice(0, 40);
  if (!name) throw new BookingError('請填客人姓名');
  return createVenueBooking(db, { ...p, customer_name: name, customer_phone: p.customer_phone?.trim().slice(0, 20) || null, venue_coach_id: coachId, slot_number: null });
}

export async function bookPilates(db, coachId, { contract_id: contractId, slot_date: slotDate, slot_start_time: slotTime, allow_over: allowOver }) {
  checkSlot(slotDate, slotTime);
  // 票券在上課那天也要還沒到期
  const mine = await db.first(`SELECT id FROM contracts WHERE id = ? AND ${USABLE}`, contractId, coachId, slotDate);
  if (!mine) throw new BookingError('這位學生的票券不能約這一天（不是您的學生、已用完、已退費或已到期）');
  return createBooking(db, { contractId, slotDate, slotTime, area: 'pilates', over: allowOver ? 'allow' : 'ask' });
}

/** 取消自己的預約：還沒開始的才行，已經開始的請櫃檯處理 */
export async function cancelOwn(db, coachId, { area, id }) {
  checkArea(area);
  const table = area === 'pilates' ? 'bookings' : 'venue_bookings';
  const b = Number.isInteger(id) ? await db.first(`SELECT * FROM ${table} WHERE id = ? AND venue_coach_id = ? AND status = 'booked'`, id, coachId) : null;
  if (!b) throw new BookingError('找不到這筆預約', 404);
  if (started(b.slot_date, b.slot_start_time)) throw new BookingError('這個時段已經開始，請找櫃檯處理');
  return area === 'pilates' ? cancelBooking(db, id) : cancelVenueBooking(db, id);
}
