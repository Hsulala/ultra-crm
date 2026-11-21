// 教練排班：固定班型、當月可上班狀況，以及約課時「只列出有空的時段」。
import { HttpError } from '../lib/http.js';
import { monthBounds, monthWeeks, taipeiToday, weekdayMon0 } from '../lib/time.js';
import { PILATES_CAPACITY, pilatesUsage } from './bookings.js';

export const SHIFTS = ['morning', 'afternoon', 'evening'];
// 約課頁可選的時段：07:00～22:00，每小時一個
export const BOOKING_HOURS = Array.from({ length: 16 }, (_, i) => `${String(7 + i).padStart(2, '0')}:00:00`);

/** 一個整點屬於哪一班（早 ～13:00、中 13:00～18:00、晚 18:00 起；跟現金交班的切法一致） */
export const shiftOfHour = (time) => {
  const h = Number(String(time).slice(0, 2));
  return h < 13 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
};

// ---------- 固定班型 ----------
export const getPattern = (db, coachId) =>
  db.all('SELECT weekday, shift FROM coach_shift_patterns WHERE coach_id = ? ORDER BY weekday, id', coachId);

/** 整份取代：entries = [{weekday: 0..6（週一 = 0）, shift}] */
export async function setPattern(db, coachId, entries) {
  const seen = new Set();
  for (const e of entries) {
    if (!Number.isInteger(e.weekday) || e.weekday < 0 || e.weekday > 6) throw new HttpError(400, '星期不正確');
    if (!SHIFTS.includes(e.shift)) throw new HttpError(400, '班次不正確');
    seen.add(`${e.weekday}|${e.shift}`);
  }
  const stmts = [db.prep('DELETE FROM coach_shift_patterns WHERE coach_id = ?', [coachId])];
  for (const k of seen) {
    const [weekday, shift] = k.split('|');
    stmts.push(db.prep('INSERT INTO coach_shift_patterns (coach_id, weekday, shift) VALUES (?, ?, ?)', [coachId, Number(weekday), shift]));
  }
  await db.batch(stmts);
  return seen.size;
}

// ---------- 當月可上班狀況 ----------
/**
 * 固定班型 − 例外（不能上班的日子／班別）＝這個月每天可上的班。
 * 沒設定固定班型的教練，預設每天三班都可以上；有班型就只看班型裡的班。
 */
export async function monthAvailability(db, coachId, year, month) {
  const [start, end] = monthBounds(year, month);
  const [pattern, unavailable] = await Promise.all([
    getPattern(db, coachId),
    db.all('SELECT unavailable_date, shift, note FROM coach_unavailabilities WHERE coach_id = ? AND unavailable_date >= ? AND unavailable_date < ? ORDER BY unavailable_date, id', coachId, start, end),
  ]);
  const off = new Set(unavailable.map((u) => `${u.unavailable_date}|${u.shift}`));
  const days = {};
  for (const week of monthWeeks(year, month)) {
    for (const date of week) {
      if (date < start || date >= end) continue;
      const base = pattern.length ? pattern.filter((p) => p.weekday === weekdayMon0(date)).map((p) => p.shift) : SHIFTS;
      days[date] = SHIFTS.filter((s) => base.includes(s) && !off.has(`${date}|${s}`));
    }
  }
  return { pattern, unavailable, days };
}

/** 店長排班用：每位教練這個月每天可上的班 { coach_id: { date: [shift] } } */
export async function monthAvailabilityAll(db, year, month) {
  const coaches = await db.all("SELECT id FROM members WHERE role = 'coach' AND is_active = 1 ORDER BY id");
  const out = {};
  for (const c of coaches) out[c.id] = (await monthAvailability(db, c.id, year, month)).days;
  return out;
}

// ---------- 約課：只列有空的時段 ----------
/**
 * 某位教練某天可以約的整點。條件：
 *  1. 教練有班：這個月店長已經發布過班表時，只列他當天有排班的時段；整個月都還沒發布就不限制（不然發布前整頁都是空的）。
 *  2. 沒有被占用：教練該時段沒有預約、沒有體驗課。
 *  3. 皮拉提斯：名額還夠（units 是這份合約要佔的名額）。
 * 過去的日期不列。
 */
export async function availableSlots(db, { coachId, date, area, units = 1 }) {
  if (date < taipeiToday()) return { date, restricted: false, shifts: [], slots: [] };
  const [start, end] = monthBounds(Number(date.slice(0, 4)), Number(date.slice(5, 7)));
  const [published, mine, busyBookings, busyTrials] = await Promise.all([
    db.value("SELECT count(*) FROM schedules WHERE status = 'published' AND work_date >= ? AND work_date < ?", start, end),
    db.all("SELECT shift FROM schedules WHERE status = 'published' AND coach_id = ? AND work_date = ?", coachId, date),
    db.all("SELECT slot_start_time t FROM bookings WHERE coach_id = ? AND slot_date = ? AND status IN ('booked', 'completed')", coachId, date),
    db.all("SELECT slot_start_time t FROM trial_bookings WHERE coach_id = ? AND slot_date = ? AND status = 'booked'", coachId, date),
  ]);
  const restricted = Number(published) > 0;
  const shifts = mine.map((r) => r.shift);
  const busy = new Set([...busyBookings, ...busyTrials].map((r) => r.t));
  const slots = [];
  for (const time of BOOKING_HOURS) {
    if (restricted && !shifts.includes(shiftOfHour(time))) continue;
    if (busy.has(time)) continue;
    if (area === 'pilates' && (await pilatesUsage(db, date, time)) + units > PILATES_CAPACITY) continue;
    slots.push(time.slice(0, 5));
  }
  return { date, restricted, shifts, slots };
}
