// 對應 app/services/booking_service.py、capacity_service.py、venue_booking_service.py
import { HttpError } from '../lib/http.js';
import { addDays, pad, taipeiParts, taipeiToday, nowMs } from '../lib/time.js';

export class BookingError extends HttpError { constructor(msg, status = 400) { super(status, msg); } }
/** 要人再確認一次才做（補登過去的日期、約超過剩餘堂數）：回 409 與 detail.confirm，畫面問過之後帶著同名參數 = true 重送 */
export class NeedsConfirm extends BookingError {
  constructor(flag, msg) { super(msg, 409); this.detail = { confirm: flag, message: msg }; }
}

// 08:00 ~ 21:00，跟現行紙本班表範圍一致
export const DAY_GRID_HOURS = Array.from({ length: 14 }, (_, i) => `${pad(8 + i)}:00:00`);
const SHIFT_SHORT_LABELS = { morning: '早', afternoon: '中', evening: '晚' };
export const PILATES_CAPACITY = 4;
const VENUE_SLOT_NUMBERS = [1, 2, 3];
export const VENUE_CAPACITY = VENUE_SLOT_NUMBERS.length;

/** 過去的日期：past = 'block' 不能約、'ask' 要再確認（後台補登）、'allow' 已確認。今天稍早的時段可以約（上完課才補約，好簽到扣堂） */
export function checkPast(slotDate, past = 'block') {
  if (past === 'allow' || slotDate >= taipeiToday()) return;
  if (past === 'ask') throw new NeedsConfirm('allow_past', `${slotDate} 已經過去了，確定要補登嗎？補登不會自動扣堂，已上堂數要到合約頁改。`);
  throw new BookingError('不能約已經過去的日期');
}

/** 學員、場租教練自己約的時候：今天已經開始的時段也不行 */
export function checkNotStarted(slotDate, slotTime) {
  const { hour, minute } = taipeiParts(nowMs());
  const today = taipeiToday();
  if (slotDate < today || (slotDate === today && slotTime <= `${pad(hour)}:${pad(minute)}:00`)) throw new BookingError('不能約已經過去的時段');
}

/** 剩餘堂數夠不夠再約 adding 堂（今天起已約、還沒簽到的也算進去）：over = 'block' 不能約、'ask' 要再確認、'allow' 已確認 */
export async function checkSessionsLeft(db, contractId, { adding = 1, over = 'ask' } = {}) {
  if (over === 'allow') return;
  const r = await db.first(`SELECT total_sessions - used_sessions AS remaining,
    (SELECT count(*) FROM bookings WHERE contract_id = contracts.id AND status = 'booked' AND slot_date >= ?) AS upcoming FROM contracts WHERE id = ?`, taipeiToday(), contractId);
  if (!r || r.upcoming + adding <= r.remaining) return;
  const text = r.remaining <= 0 ? '這份合約的堂數已經用完' : `這份合約剩 ${r.remaining} 堂、已經約了 ${r.upcoming} 堂，${adding > 1 ? `再約 ${adding} 堂` : '再約'}就超過了`;
  if (over === 'ask') throw new NeedsConfirm('allow_over', `${text}，多約的課沒辦法簽到扣堂（續約後要改用新合約重約）。還是要先約嗎？`);
  throw new BookingError(text);
}

export async function contractUnitCount(db, contractId) {
  const n = await db.value('SELECT count(*) FROM contract_members WHERE contract_id = ?', contractId);
  return n >= 2 ? 2 : 1;
}

/** 這個時段已用掉的皮拉提斯名額（1對2 合約佔 2 個） */
export async function pilatesUsage(db, slotDate, slotTime) {
  // 體驗課每人佔 1 個名額
  return db.value(`SELECT coalesce(sum(CASE WHEN (SELECT count(*) FROM contract_members cm WHERE cm.contract_id = b.contract_id) >= 2 THEN 2 ELSE 1 END), 0)
    + (SELECT count(*) FROM trial_bookings t WHERE t.area = 'pilates' AND t.slot_date = ?1 AND t.slot_start_time = ?2 AND t.status = 'booked')
    FROM bookings b WHERE b.area = 'pilates' AND b.slot_date = ?1 AND b.slot_start_time = ?2 AND b.status IN ('booked', 'completed')`, slotDate, slotTime);
}

/**
 * 約課。coach_id 沒填就跟著合約的教練走（皮拉提斯合約可能是場租教練開的）。
 * 名額檢查與寫入放在同一個指令裡（INSERT … SELECT … WHERE 名額夠），D1 一次只執行一個寫入，所以不會超賣——
 * 取代原本 PostgreSQL 的 advisory lock。剩餘堂數也一樣在寫入時再檢查一次。
 * past、over：過去的日期、超過剩餘堂數時怎麼處理，見 checkPast、checkSessionsLeft。
 */
export async function createBooking(db, { contractId, slotDate, slotTime, area, createdById = null, coachId = null, past = 'block', over = 'ask' }) {
  if (!['strength', 'pilates'].includes(area)) throw new BookingError('area 必須是 strength 或 pilates');
  const contract = await db.first('SELECT * FROM contracts WHERE id = ?', contractId);
  // FREE（贈送的堂數）也可以約，只有退費的不行
  if (!contract || contract.status === 'refunded') throw new BookingError('找不到有效的合約（已退費的合約不能約課）');
  checkPast(slotDate, past);

  let venueCoachId = null;
  if (coachId == null) { coachId = contract.coach_id; venueCoachId = contract.venue_coach_id; }

  const existing = coachId != null
    ? await db.first("SELECT id FROM bookings WHERE coach_id = ? AND slot_date = ? AND slot_start_time = ? AND status IN ('booked', 'completed') LIMIT 1", coachId, slotDate, slotTime)
    : await db.first("SELECT id FROM bookings WHERE venue_coach_id = ? AND slot_date = ? AND slot_start_time = ? AND status IN ('booked', 'completed') LIMIT 1", venueCoachId, slotDate, slotTime);
  if (existing) throw new BookingError('這位教練在這個時段已經有其他預約了');
  if (coachId != null && await db.first("SELECT id FROM trial_bookings WHERE coach_id = ? AND slot_date = ? AND slot_start_time = ? AND status = 'booked' LIMIT 1", coachId, slotDate, slotTime)) {
    throw new BookingError('這位教練在這個時段已經有體驗課了');
  }

  let units = 0;
  if (area === 'pilates') {
    units = await contractUnitCount(db, contractId);
    const used = await pilatesUsage(db, slotDate, slotTime);
    if (used + units > PILATES_CAPACITY) throw new BookingError(`該時段皮拉提斯名額已滿（目前 ${used}/${PILATES_CAPACITY}，還需要 ${units} 個名額）`);
  }
  // 時段確定約得成才問剩餘堂數。補登過去的日期不佔用之後的堂數，不用檢查
  const today = taipeiToday();
  const limited = over !== 'allow' && slotDate >= today;
  if (limited) await checkSessionsLeft(db, contractId, { over });

  const capacityGuard = area === 'pilates'
    ? `AND (SELECT coalesce(sum(CASE WHEN (SELECT count(*) FROM contract_members cm WHERE cm.contract_id = b.contract_id) >= 2 THEN 2 ELSE 1 END), 0)
         FROM bookings b WHERE b.area = 'pilates' AND b.slot_date = ?4 AND b.slot_start_time = ?5 AND b.status IN ('booked', 'completed'))
       + (SELECT count(*) FROM trial_bookings t WHERE t.area = 'pilates' AND t.slot_date = ?4 AND t.slot_start_time = ?5 AND t.status = 'booked') + ${units} <= ${PILATES_CAPACITY}`
    : '';
  const sessionsGuard = limited
    ? `AND (SELECT count(*) FROM bookings n WHERE n.contract_id = ?3 AND n.status = 'booked' AND n.slot_date >= ?8) < (SELECT total_sessions - used_sessions FROM contracts WHERE id = ?3)`
    : '';
  let row;
  try {
    row = await db.first(`INSERT INTO bookings (coach_id, venue_coach_id, contract_id, slot_date, slot_start_time, area, status, created_by_id)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'booked', ?7 WHERE 1 = 1 ${capacityGuard} ${sessionsGuard} RETURNING *`,
    coachId, venueCoachId, contractId, slotDate, slotTime, area, createdById, ...(limited ? [today] : []));
  } catch (error) {
    if (/UNIQUE constraint failed/.test(error.message)) throw new BookingError('這位教練在這個時段已經有其他預約了');
    throw error;
  }
  if (!row) {
    if (limited) await checkSessionsLeft(db, contractId, { over });
    const used = await pilatesUsage(db, slotDate, slotTime);
    throw new BookingError(`該時段皮拉提斯名額已滿（目前 ${used}/${PILATES_CAPACITY}，還需要 ${units} 個名額）`);
  }
  return row;
}

export const MAX_REPEAT_WEEKS = 12;

/**
 * 固定每週重複約課：從 slotDate 起每隔 7 天約一堂，共 weeks 堂（含第一週）。
 * 某一週撞到（教練時段被占、皮拉提斯名額滿）就跳過那一週，其餘照建，回報 { created, conflicts: [{ slot_date, reason }] }。
 * 次數不能超過合約剩餘堂數（約課不扣堂，扣堂在簽到時，但約超過剩餘堂數沒有意義）；加上已經約好的會超過時，先問一次再約。
 */
export async function createRecurringBookings(db, { weeks, over = 'ask', ...p }) {
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_REPEAT_WEEKS) throw new BookingError(`重複週數必須是 1 到 ${MAX_REPEAT_WEEKS}`);
  if (weeks === 1) return { created: [await createBooking(db, { ...p, over })], conflicts: [] };
  const c = await db.first('SELECT total_sessions, used_sessions FROM contracts WHERE id = ?', p.contractId);
  if (c && weeks > c.total_sessions - c.used_sessions) throw new BookingError(`這份合約只剩 ${c.total_sessions - c.used_sessions} 堂，最多只能重複 ${c.total_sessions - c.used_sessions} 週`);
  checkPast(p.slotDate, p.past);
  await checkSessionsLeft(db, p.contractId, { adding: weeks, over });
  const created = [];
  const conflicts = [];
  for (let i = 0; i < weeks; i += 1) {
    const slotDate = addDays(p.slotDate, i * 7);
    try {
      created.push(await createBooking(db, { ...p, slotDate, over: over === 'allow' ? 'allow' : 'block' }));
    } catch (error) {
      if (!(error instanceof BookingError)) throw error;
      conflicts.push({ slot_date: slotDate, reason: error.message });
    }
  }
  if (!created.length) throw new BookingError(`每一週都約不成：${conflicts.map((x) => `${x.slot_date}（${x.reason}）`).join('、')}`);
  return { created, conflicts };
}

/** 簽到後「約下一堂」：同一份合約、同一位教練、同一時段，下週同一天。下週已經有約了就直接回傳那一筆 */
export async function bookNextWeek(db, { bookingId, coachId, createdById = null, over = 'ask' }) {
  const b = await db.first('SELECT * FROM bookings WHERE id = ?', bookingId);
  if (!b) throw new BookingError('找不到這筆預約', 404);
  if (b.coach_id !== coachId) throw new BookingError('只能幫自己的學生約課', 403);
  const slotDate = addDays(b.slot_date, 7);
  const dup = await db.first("SELECT * FROM bookings WHERE contract_id = ? AND slot_date = ? AND slot_start_time = ? AND status IN ('booked', 'completed') LIMIT 1", b.contract_id, slotDate, b.slot_start_time);
  if (dup) return { booking: dup, already: true };
  const booking = await createBooking(db, { contractId: b.contract_id, slotDate, slotTime: b.slot_start_time, area: b.area, coachId: b.coach_id, createdById, over });
  return { booking, already: false };
}

/** 改期：新時段約得成才取消舊的（約不成就丟錯、舊的不動）。只能改還沒簽到的、而且只能改自己的。總堂數沒有變多，不檢查剩餘堂數 */
export async function rescheduleBooking(db, { bookingId, coachId, slotDate, slotTime, createdById = null }) {
  const b = await db.first('SELECT * FROM bookings WHERE id = ?', bookingId);
  if (!b) throw new BookingError('找不到這筆預約', 404);
  if (b.coach_id !== coachId) throw new BookingError('只能改自己的預約', 403);
  if (b.status !== 'booked') throw new BookingError('只有還沒簽到的預約可以改期');
  if (b.slot_date === slotDate && b.slot_start_time === slotTime) throw new BookingError('新時段跟原本一樣');
  const next = await createBooking(db, { contractId: b.contract_id, slotDate, slotTime, area: b.area, coachId: b.coach_id, createdById, over: 'allow' });
  await cancelBooking(db, b.id);
  return next;
}

export async function cancelBooking(db, id) {
  // 已簽到（扣過堂）的不能直接取消，要先請教練改回「未簽」，堂數才會退回去
  const row = await db.first("UPDATE bookings SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now') WHERE id = ? AND status IN ('booked', 'no_show') RETURNING *", id);
  if (!row) {
    const existing = await db.first('SELECT status FROM bookings WHERE id = ?', id);
    if (existing?.status === 'completed') throw new BookingError('這堂課已經簽到、扣過堂數，請教練先改回「未簽」再取消');
    throw new BookingError('找不到這筆預約', 404);
  }
  return row;
}


// ---- 體驗課 ----
export const TRIAL_FEES = { strength: 500, pilates: 900 };
const TRIAL_ITEM = { strength: 'PT體驗', pilates: 'PL體驗' };

/**
 * 體驗課：不需要合約。佔用教練時段（皮拉提斯另佔 1 個名額），同時記一筆體驗費營收（日期＝上課日）。
 * 營收與預約放在同一個 batch，一起成功或一起失敗。
 */
export async function createTrialBooking(db, p) {
  const area = p.area;
  if (!TRIAL_FEES[area]) throw new BookingError('課程類型必須是重訓或皮拉提斯');
  const name = String(p.customer_name ?? '').trim();
  if (!name) throw new BookingError('請填體驗者姓名');
  const coach = await db.first("SELECT id, name FROM members WHERE id = ? AND role = 'coach' AND is_active = 1", p.coach_id);
  if (!coach) throw new BookingError('請選擇店內教練');
  checkPast(p.slot_date, p.past);
  const busy = await db.first(`SELECT 1 FROM bookings WHERE coach_id = ?1 AND slot_date = ?2 AND slot_start_time = ?3 AND status IN ('booked', 'completed')
    UNION ALL SELECT 1 FROM trial_bookings WHERE coach_id = ?1 AND slot_date = ?2 AND slot_start_time = ?3 AND status = 'booked' LIMIT 1`, coach.id, p.slot_date, p.slot_start_time);
  if (busy) throw new BookingError(`${coach.name} 在這個時段已經有預約了`);
  if (area === 'pilates') {
    const used = await pilatesUsage(db, p.slot_date, p.slot_start_time);
    if (used + 1 > PILATES_CAPACITY) throw new BookingError(`該時段皮拉提斯名額已滿（目前 ${used}/${PILATES_CAPACITY}）`);
  }
  const fee = p.fee == null ? TRIAL_FEES[area] : Number(p.fee);
  const payment = String(p.payment_method ?? '').trim() || '現金';
  const phone = String(p.customer_phone ?? '').trim() || null;
  try {
    const out = await db.batch([
      db.prep(`INSERT INTO revenue_details (entry_date, item_category, item_name, coach_id, coach_name, customer_name, content, payment_method, amount, entered_by_id, remittance_last5)
        VALUES (?, 'coaching', ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [p.slot_date, TRIAL_ITEM[area], coach.id, coach.name, name, phone ? `體驗課（電話 ${phone}）` : '體驗課', payment, fee, p.admin_id, p.remittance_last5 || null]),
      db.prep(`INSERT INTO trial_bookings (coach_id, area, slot_date, slot_start_time, customer_name, customer_phone, fee, revenue_id, created_by_admin_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, last_insert_rowid(), ?) RETURNING *`, [coach.id, area, p.slot_date, p.slot_start_time, name, phone, fee, p.admin_id]),
    ]);
    return out[1].results[0];
  } catch (error) {
    if (/UNIQUE constraint failed/.test(error.message)) throw new BookingError(`${coach.name} 在這個時段已經有體驗課了`);
    throw error;
  }
}

/** 取消體驗課：連同體驗費營收一起刪；那天現金已交班結帳的話營收保留，請手動沖銷 */
export async function cancelTrialBooking(db, id) {
  const t = await db.first("SELECT * FROM trial_bookings WHERE id = ? AND status = 'booked'", id);
  if (!t) throw new BookingError('找不到這筆體驗課', 404);
  const rev = t.revenue_id ? await db.first('SELECT * FROM revenue_details WHERE id = ?', t.revenue_id) : null;
  const locked = rev && /現金/.test(rev.payment_method) && await db.first('SELECT 1 FROM cash_closings WHERE business_date = ? LIMIT 1', rev.entry_date);
  const stmts = [db.prep("UPDATE trial_bookings SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now') WHERE id = ?", [t.id])];
  if (rev && !locked) stmts.unshift(db.prep('DELETE FROM revenue_details WHERE id = ?', [rev.id]));
  await db.batch(stmts);
  return { revenue_removed: !!(rev && !locked) };
}

export const bookingsForCoach = (db, coachId) =>
  db.all("SELECT * FROM bookings WHERE coach_id = ? AND status = 'booked' ORDER BY slot_date, slot_start_time, id", coachId);

export const bookingOut = (b) => ({
  id: b.id, coach_id: b.coach_id, venue_coach_id: b.venue_coach_id, contract_id: b.contract_id,
  slot_date: b.slot_date, slot_start_time: b.slot_start_time, area: b.area, status: b.status,
});

// ---- 場租 ----
/** 一樓場租是重訓區，只列重訓合約：沒退費、沒過期、還有堂數 */
export async function venueStudentsWithSessions(db, today) {
  return db.all(`SELECT venue_coach_id, coach_name, names, min(size, 2) AS party_size, sum(remaining) AS remaining FROM (
      SELECT c.id, c.venue_coach_id, v.name AS coach_name, c.total_sessions - c.used_sessions AS remaining,
        (SELECT group_concat(name, '、') FROM (SELECT m.name FROM contract_members cm JOIN members m ON m.id = cm.member_id WHERE cm.contract_id = c.id ORDER BY m.id)) AS names,
        (SELECT group_concat(member_id) FROM (SELECT member_id FROM contract_members WHERE contract_id = c.id ORDER BY member_id)) AS ids,
        (SELECT count(*) FROM contract_members WHERE contract_id = c.id) AS size
      FROM contracts c JOIN venue_rental_coaches v ON v.id = c.venue_coach_id AND v.is_active = 1
      WHERE c.course_type = 'strength' AND c.status <> 'refunded' AND c.used_sessions < c.total_sessions AND (c.expiry_date IS NULL OR c.expiry_date >= ?)
    ) WHERE size > 0 GROUP BY venue_coach_id, ids ORDER BY coach_name, names`, today);
}
export async function createVenueBooking(db, p) {
  const area = p.area ?? 'strength';
  if (area !== 'strength') throw new BookingError('場租教練只租一樓重訓區，area 只能是 strength');
  if (![1, 2].includes(p.party_size)) throw new BookingError('party_size 只能是 1 或 2');
  checkPast(p.slot_date, p.past);
  const booked = new Set((await db.all("SELECT slot_number FROM venue_bookings WHERE slot_date = ? AND slot_start_time = ? AND status = 'booked'", p.slot_date, p.slot_start_time)).map((r) => r.slot_number));
  let slot = p.slot_number ?? null;
  if (slot == null) {
    const free = VENUE_SLOT_NUMBERS.filter((n) => !booked.has(n));
    if (!free.length) throw new BookingError(`這個時段場租名額已滿（${VENUE_SLOT_NUMBERS.length}/${VENUE_SLOT_NUMBERS.length}）`);
    slot = free[0];
  } else {
    if (!VENUE_SLOT_NUMBERS.includes(slot)) throw new BookingError('slot_number 只能是 1、2 或 3');
    if (booked.has(slot)) throw new BookingError('這個檔期剛剛已經被約走了，請重新整理頁面');
  }
  try {
    return await db.first(`INSERT INTO venue_bookings (venue_coach_id, customer_name, customer_phone, party_size, slot_date, slot_start_time, slot_number, area, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'booked') RETURNING *`,
    p.venue_coach_id, p.customer_name, p.customer_phone ?? null, p.party_size, p.slot_date, p.slot_start_time, slot, area);
  } catch (error) {
    if (/UNIQUE constraint failed/.test(error.message)) throw new BookingError('這個檔期剛剛已經被約走了，請重新整理頁面');
    if (/FOREIGN KEY constraint failed/.test(error.message)) throw new BookingError('找不到這位場租教練');
    throw error;
  }
}

export async function cancelVenueBooking(db, id) {
  const row = await db.first("UPDATE venue_bookings SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now') WHERE id = ? RETURNING *", id);
  if (!row) throw new BookingError('找不到這筆預約', 404);
  return row;
}

export const venueBookingOut = (b) => ({
  id: b.id, venue_coach_id: b.venue_coach_id, customer_name: b.customer_name, customer_phone: b.customer_phone, party_size: b.party_size,
  slot_date: b.slot_date, slot_start_time: b.slot_start_time, slot_number: b.slot_number, area: b.area, status: b.status,
});

const names = (members) => members.map((m) => m.name).join('、');

/**
 * 總覽「今天」卡片：從當天的課表（buildDayGrid 的結果）整理出還沒上的課，照時間排，同一個時段放在一起。
 * nowHour＝台北現在幾點；正在上的那一堂（同一個小時）也算「還沒上完」。已點名完成、未到的不列。
 */
export function upcomingClasses(grid, nowHour) {
  const all = [];
  const add = (h, b, coach, area) => all.push({
    hour: Number(String(h).slice(0, 2)), time: String(h).slice(0, 5), who: b.students ?? b.label, coach, area,
    done: b.status === 'completed' || b.status === 'no_show',
  });
  for (const col of grid.columns) for (const h of grid.hours) for (const b of col.cells[h] ?? []) add(h, b, col.coach_name, '重訓');
  for (const h of grid.hours) for (const b of grid.pilates_cells[h] ?? []) add(h, b, b.coach, '皮拉提斯');
  for (const col of grid.venue_columns) for (const h of grid.hours) for (const b of col.cells[h] ?? []) add(h, b, b.coach, null);
  const left = all.filter((x) => !x.done && x.hour >= nowHour).sort((a, b) => a.hour - b.hour);
  const slots = [];
  for (const x of left) {
    const last = slots[slots.length - 1];
    if (last && last.time === x.time) last.classes.push(x);
    else slots.push({ time: x.time, now: x.hour === nowHour, classes: [x] });
  }
  return { booked: all.length, left: left.length, next: slots[0] ?? null, later: slots.slice(1, 4) };
}

/** 總覽頁的當天網格（對應 build_day_grid）；所有查詢一次送出 */
export async function buildDayGrid(db, date) {
  const ACTIVE_COACHES = "SELECT id FROM members WHERE role = 'coach' AND is_active = 1";
  // 可以約課的合約：進行中＋FREE（贈送的堂數），還有剩餘堂數
  const RELEVANT = `SELECT id FROM contracts WHERE status IN ('active', 'free') AND total_sessions > used_sessions AND (course_type = 'pilates' OR (course_type = 'strength' AND coach_id IN (${ACTIVE_COACHES})))
    UNION SELECT contract_id FROM bookings WHERE slot_date = ?1 AND status <> 'cancelled'`;
  const [coaches, schedules, bookings, contracts, studentRows, venueRows, venueBookings, trials, sheetRows] = await db.many([
    ["SELECT * FROM members WHERE role = 'coach' AND is_active = 1 ORDER BY id"],
    ['SELECT * FROM schedules WHERE work_date = ? AND coach_id IS NOT NULL ORDER BY id', date],
    ["SELECT * FROM bookings WHERE slot_date = ? AND status <> 'cancelled' ORDER BY slot_start_time, id", date],
    [`SELECT * FROM contracts WHERE status IN ('active', 'free') AND total_sessions > used_sessions AND (course_type = 'pilates' OR (course_type = 'strength' AND coach_id IN (${ACTIVE_COACHES}))) ORDER BY id`],
    [`SELECT cm.contract_id, m.* FROM contract_members cm JOIN members m ON m.id = cm.member_id WHERE cm.contract_id IN (${RELEVANT}) ORDER BY m.id`, date],
    ['SELECT id, name FROM venue_rental_coaches'],
    ["SELECT * FROM venue_bookings WHERE slot_date = ? AND status = 'booked' ORDER BY slot_start_time, id", date],
    ["SELECT * FROM trial_bookings WHERE slot_date = ? AND status = 'booked' ORDER BY slot_start_time, id", date],
    ['SELECT * FROM schedule_classes WHERE class_date = ? ORDER BY start_time, id', date],
  ]);
  // 館方班表匯入的課（只供查看）。同一位教練／同一個檔期那個時段已經有系統的預約，就只顯示系統的
  const sheetHour = (s) => `${pad(s.hour)}:00:00`;
  const sheetAt = (h, test) => sheetRows.filter((s) => sheetHour(s) === h && test(s)).map((s) => {
    const students = `${s.start_time === `${pad(s.hour)}:00` ? '' : `${s.start_time} `}${s.students}`;
    return { booking_id: s.id, kind: 'sheet', students, name: s.coach_name };
  });
  const coachBusy = (coachId, h) => bookings.some((b) => b.coach_id === coachId && b.slot_start_time === h) || trials.some((t) => t.coach_id === coachId && t.slot_start_time === h);
  const shiftsByCoach = new Map();
  for (const s of schedules) { if (!shiftsByCoach.has(s.coach_id)) shiftsByCoach.set(s.coach_id, []); shiftsByCoach.get(s.coach_id).push(s.shift); }
  const strength = new Map();
  const pilatesByHour = new Map(DAY_GRID_HOURS.map((h) => [h, []]));
  for (const b of bookings) {
    if (b.area === 'pilates') { if (!pilatesByHour.has(b.slot_start_time)) pilatesByHour.set(b.slot_start_time, []); pilatesByHour.get(b.slot_start_time).push(b); }
    else if (b.coach_id != null) { const k = `${b.coach_id}|${b.slot_start_time}`; if (!strength.has(k)) strength.set(k, []); strength.get(k).push(b); }
  }
  const studentsByContract = new Map();
  for (const { contract_id: cid, ...m } of studentRows) { if (!studentsByContract.has(cid)) studentsByContract.set(cid, []); studentsByContract.get(cid).push(m); }
  const students = (cid) => studentsByContract.get(cid) ?? [];
  const coachContracts = (coachId) => contracts.filter((c) => c.course_type === 'strength' && c.coach_id === coachId);
  const pilatesContracts = contracts.filter((c) => c.course_type === 'pilates');
  const leftLabel = (c) => `${c.status === 'free' ? 'FREE・' : ''}剩${c.total_sessions - c.used_sessions}堂`;

  const columns = coaches.map((coach) => {
    const cells = {};
    for (const h of DAY_GRID_HOURS) {
      cells[h] = [
        ...(strength.get(`${coach.id}|${h}`) ?? []).map((b) => ({ booking_id: b.id, kind: 'booking', status: b.status, label: names(students(b.contract_id)), students: names(students(b.contract_id)) })),
        ...trials.filter((t) => t.area === 'strength' && t.coach_id === coach.id && t.slot_start_time === h).map((t) => ({ booking_id: t.id, kind: 'trial', label: `【體驗】${t.customer_name}`, students: `【體驗】${t.customer_name}` })),
        ...(coachBusy(coach.id, h) ? [] : sheetAt(h, (s) => s.coach_id === coach.id && s.area === 'strength').map((s) => ({ ...s, label: s.students }))),
      ];
    }
    return {
      coach_id: coach.id,
      coach_name: coach.name,
      shift_labels: (shiftsByCoach.get(coach.id) ?? []).map((s) => SHIFT_SHORT_LABELS[s] ?? s),
      cells,
      contract_options: coachContracts(coach.id).map((c) => ({ contract_id: c.id, label: `${names(students(c.id))}（${leftLabel(c)}）` })),
    };
  });

  const venueNames = new Map(venueRows.map((v) => [v.id, v.name]));
  const venueColumns = VENUE_SLOT_NUMBERS.map((slot) => {
    const cells = {};
    for (const h of DAY_GRID_HOURS) {
      cells[h] = venueBookings.filter((vb) => vb.slot_number === slot && vb.slot_start_time === h).map((vb) => ({
        booking_id: vb.id,
        label: `${vb.customer_name}／${venueNames.get(vb.venue_coach_id) ?? '?'}${vb.party_size === 2 ? '(1對2)' : ''}`,
        venue_coach_id: vb.venue_coach_id,
        students: `${vb.customer_name}${vb.party_size === 2 ? '(1對2)' : ''}`, coach: `${venueNames.get(vb.venue_coach_id) ?? '?'}（場租）`,
      }));
      if (!cells[h].length) cells[h] = sheetAt(h, (s) => s.sheet === `場租${slot}`).map((s) => ({ ...s, label: s.name ? `${s.students}／${s.name}` : s.students, coach: `${s.name ?? '?'}（場租）` }));
    }
    return { slot_number: slot, cells };
  });

  const coachNames = new Map(coaches.map((c) => [c.id, c.name]));
  const pilatesOptions = pilatesContracts.map((c) => {
    const coachLabel = c.coach_id != null ? (coachNames.get(c.coach_id) ?? '?') : `${venueNames.get(c.venue_coach_id) ?? '?'}（場租）`;
    return { contract_id: c.id, label: `${names(students(c.id))}（${coachLabel}・${leftLabel(c)}）` };
  });
  const pilatesCells = {};
  for (const h of DAY_GRID_HOURS) {
    pilatesCells[h] = (pilatesByHour.get(h) ?? []).map((b) => {
      const s = students(b.contract_id);
      const coachName = b.coach_id != null ? (coachNames.get(b.coach_id) ?? '?') : (venueNames.get(b.venue_coach_id) ?? '?');
      return { booking_id: b.id, kind: 'booking', status: b.status, coach_id: b.coach_id, label: `${names(s)}／${coachName}${s.length >= 2 ? '(1對2)' : ''}`, students: names(s), coach: coachName };
    });
    for (const t of trials.filter((x) => x.area === 'pilates' && x.slot_start_time === h)) {
      pilatesCells[h].push({ booking_id: t.id, kind: 'trial', coach_id: t.coach_id, label: `【體驗】${t.customer_name}／${coachNames.get(t.coach_id) ?? '?'}`, students: `【體驗】${t.customer_name}`, coach: coachNames.get(t.coach_id) ?? '?' });
    }
    for (const s of sheetAt(h, (x) => x.area === 'pilates' && !x.sheet.startsWith('場租') && !(x.coach_id != null && coachBusy(x.coach_id, h)))) pilatesCells[h].push({ ...s, label: s.name ? `${s.students}／${s.name}` : s.students, coach: s.name ?? '?' });
  }
  return { hours: DAY_GRID_HOURS, columns, venue_columns: venueColumns, pilates_cells: pilatesCells, pilates_contract_options: pilatesOptions };
}
