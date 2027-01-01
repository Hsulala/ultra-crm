// 館方 Google 班表上實際約的課。已經上過的、或對不到合約的 → schedule_classes（只供查看）；
// 還沒上、對得到合約的 → 正式預約（bookings／venue_bookings），教練可以照常簽到扣堂。
// 一律只補沒有的：同一位教練同一個時段已經有資料就不動。
import { HttpError } from '../lib/http.js';
import { isDate, taipeiToday } from '../lib/time.js';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX = 3000;
const list = (v) => { if (v == null) return []; if (!Array.isArray(v) || v.length > MAX) throw new HttpError(400, '資料格式不正確'); return v; };
const bad = (what, r) => { throw new HttpError(400, `${what}資料不正確：${JSON.stringify(r).slice(0, 120)}`); };

// 一列一個陣列，少傳一點：[日期, 幾點, 實際時間, 班表哪一頁, 教練, 類型, 學員]
const CLASS_ROWS = `SELECT j.value ->> 0 AS class_date, j.value ->> 1 AS hour, j.value ->> 2 AS start_time, j.value ->> 3 AS sheet, j.value ->> 4 AS coach_name, j.value ->> 5 AS area, j.value ->> 6 AS students FROM json_each(?1) j`;
const CLASS_NEW = `FROM (${CLASS_ROWS}) r WHERE NOT EXISTS (SELECT 1 FROM schedule_classes s WHERE s.class_date = r.class_date AND s.hour = r.hour AND s.sheet = r.sheet)`;
// [日期, 幾點, 店內教練, 合約 id, 類型]：教練那個時段、或這份合約那天已經有預約就不加
const BOOK_NEW = `FROM (SELECT j.value ->> 0 AS d, printf('%02d:00:00', j.value ->> 1) AS t, j.value ->> 3 AS contract_id, j.value ->> 4 AS area,
      (SELECT min(id) FROM members WHERE role = 'coach' AND upper(name) = upper(j.value ->> 2)) AS coach_id FROM json_each(?1) j) r
    JOIN contracts c ON c.id = r.contract_id AND c.status <> 'refunded'
    WHERE r.coach_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.slot_date = r.d AND b.status <> 'cancelled' AND ((b.coach_id = r.coach_id AND b.slot_start_time = r.t) OR (b.contract_id = r.contract_id AND b.slot_start_time = r.t)))
      AND NOT EXISTS (SELECT 1 FROM trial_bookings x WHERE x.coach_id = r.coach_id AND x.slot_date = r.d AND x.slot_start_time = r.t AND x.status = 'booked')`;
// [日期, 幾點, 檔期 1～3, 場租教練, 學員, 人數]
const VENUE_NEW = `FROM (SELECT j.value ->> 0 AS d, printf('%02d:00:00', j.value ->> 1) AS t, j.value ->> 2 AS slot, j.value ->> 4 AS customer, j.value ->> 5 AS party,
      (SELECT min(id) FROM venue_rental_coaches WHERE upper(name) = upper(j.value ->> 3)) AS vid FROM json_each(?1) j) r
    WHERE r.vid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM venue_bookings b WHERE b.slot_date = r.d AND b.slot_start_time = r.t AND b.status = 'booked' AND (b.slot_number = r.slot OR b.venue_coach_id = r.vid))`;

/** commit = false 只回報會寫入幾筆；true 才寫，三種資料同一個 batch，一起成功或一起失敗 */
export async function importSchedule(db, body, { batch, commit }) {
  const classes = list(body?.classes); const bookings = list(body?.bookings); const venue = list(body?.venue);
  for (const r of classes) if (!Array.isArray(r) || !isDate(r[0]) || !Number.isInteger(r[1]) || !TIME.test(r[2]) || !r[3] || !['strength', 'pilates'].includes(r[5]) || !String(r[6] ?? '').trim()) bad('班表', r);
  const today = taipeiToday();
  for (const r of bookings) if (!Array.isArray(r) || !isDate(r[0]) || r[0] < today || !Number.isInteger(r[1]) || !Number.isInteger(r[3]) || !['strength', 'pilates'].includes(r[4])) bad('預約', r);
  for (const r of venue) if (!Array.isArray(r) || !isDate(r[0]) || r[0] < today || !Number.isInteger(r[1]) || ![1, 2, 3].includes(r[2]) || !r[4] || ![1, 2].includes(r[5])) bad('場租預約', r);
  const [c, b, v] = [classes, bookings, venue].map((x) => JSON.stringify(x));
  const [nc, nb, nv] = (await db.many([[`SELECT count(*) AS n ${CLASS_NEW}`, c], [`SELECT count(*) AS n ${BOOK_NEW}`, b], [`SELECT count(*) AS n ${VENUE_NEW}`, v]])).map((r) => Number(r[0].n));
  const report = { classes: nc, bookings: nb, venue: nv, skipped: classes.length + bookings.length + venue.length - nc - nb - nv, committed: Boolean(commit) };
  if (commit) {
    await db.batch([
      db.prep(`INSERT INTO schedule_classes (class_date, hour, start_time, sheet, coach_id, coach_name, area, students, import_batch)
        SELECT class_date, hour, start_time, sheet, (SELECT min(id) FROM members WHERE role = 'coach' AND upper(name) = upper(r.sheet)), coach_name, area, students, ?2 ${CLASS_NEW}`, [c, batch]),
      db.prep(`INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area, status, import_batch) SELECT r.coach_id, r.contract_id, r.d, r.t, r.area, 'booked', ?2 ${BOOK_NEW}`, [b, batch]),
      db.prep(`INSERT INTO venue_bookings (venue_coach_id, customer_name, party_size, slot_date, slot_start_time, slot_number, area, status, import_batch)
        SELECT r.vid, r.customer, r.party, r.d, r.t, r.slot, 'strength', 'booked', ?2 ${VENUE_NEW}`, [v, batch]),
    ]);
    report.batch = batch;
  }
  return report;
}

/** 班表上還沒上的課取消時，從課表拿掉 */
export async function removeScheduleClass(db, id) {
  const res = await db.run('DELETE FROM schedule_classes WHERE id = ?', id);
  if (!res.changes) throw new HttpError(404, '找不到這堂課');
}
