// 每位教練「平常的課」（每週固定時段）。從班表整理匯入，之後店長在排班頁增減；不是預約、不扣堂。
import { HttpError } from '../lib/http.js';
import { SHIFTS } from './availability.js';

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const isWeekday = (n) => Number.isInteger(n) && n >= 0 && n <= 6;

/** 依星期分好：[{ weekday, label, classes }]，週一開始；沒有課的星期也列 */
export async function weeklyClasses(db) {
  const rows = await db.all('SELECT * FROM weekly_classes ORDER BY weekday, start_time, coach_id IS NULL, coach_id, coach_name, id');
  return {
    count: rows.length,
    // 系統教練在前、場租在後
    coaches: [...new Set([...rows].sort((a, b) => (a.coach_id ?? 1e9) - (b.coach_id ?? 1e9) || a.coach_name.localeCompare(b.coach_name)).map((r) => r.coach_name))],
    days: [...'一二三四五六日'].map((label, weekday) => ({ weekday, label, classes: rows.filter((r) => r.weekday === weekday) })),
  };
}

function check(p) {
  const row = {
    coach_id: p.coach_id ?? null, coach_name: text(p.coach_name, 40), weekday: p.weekday, start_time: text(p.start_time, 5),
    students: text(p.students, 80), course_type: p.course_type || null, note: text(p.note, 80) || null,
  };
  if (!isWeekday(row.weekday)) throw new HttpError(400, '星期不正確');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(row.start_time)) throw new HttpError(400, '時間不正確');
  if (!row.coach_name) throw new HttpError(400, '請選擇教練');
  if (!row.students) throw new HttpError(400, '請填學員姓名');
  if (row.course_type && !['strength', 'pilates'].includes(row.course_type)) throw new HttpError(400, '課程類型不正確');
  return row;
}
// 已經有的同一堂課不重複加
const INSERT = `INSERT INTO weekly_classes (coach_id, coach_name, weekday, start_time, students, course_type, note)
  SELECT j.value ->> 'coach_id', j.value ->> 'coach_name', j.value ->> 'weekday', j.value ->> 'start_time', j.value ->> 'students', j.value ->> 'course_type', j.value ->> 'note'
  FROM json_each(?) j WHERE true ON CONFLICT (coach_name, weekday, start_time, students) DO NOTHING`;

export async function addWeeklyClass(db, p) {
  const coach = await db.first("SELECT id, name FROM members WHERE id = ? AND role = 'coach'", p.coach_id);
  if (!coach) throw new HttpError(400, '找不到這位教練');
  const row = check({ ...p, coach_name: coach.name });
  const same = await db.first('SELECT id FROM weekly_classes WHERE coach_name = ? AND weekday = ? AND start_time = ? AND students = ?', row.coach_name, row.weekday, row.start_time, row.students);
  if (same) throw new HttpError(400, '這堂課已經在表上了');
  await db.batch([db.prep(INSERT, [JSON.stringify([row])])]);
}

export async function removeWeeklyClass(db, id) {
  await db.batch([db.prep('DELETE FROM weekly_classes WHERE id = ?', [id])]);
}

/**
 * 從班表整理好的資料匯入。classes：平常的課；patterns：{ 教練名稱: [[星期, 班別]] }。
 * 已經有固定班型的教練（自己在 LINE 設定過）不動。commit = false 只回報會寫入什麼。
 */
export async function importWeekly(db, { classes = [], patterns = {} }, commit) {
  if (!Array.isArray(classes) || classes.length > 2000) throw new HttpError(400, '資料格式不正確');
  const coaches = await db.all("SELECT m.id, m.name, EXISTS (SELECT 1 FROM coach_shift_patterns p WHERE p.coach_id = m.id) AS has FROM members m WHERE m.role = 'coach' ORDER BY m.id DESC");
  const byName = new Map(coaches.map((m) => [m.name.trim().toUpperCase(), m])); // 同名取最早建立的
  const rows = classes.map((p) => { const coach = byName.get(text(p.coach_name, 40).toUpperCase()); return check({ ...p, coach_id: coach?.id ?? null, coach_name: coach?.name ?? p.coach_name }); });
  const key = (r) => [r.coach_name, r.weekday, r.start_time, r.students].join('|');
  const have = new Set((await db.all('SELECT coach_name, weekday, start_time, students FROM weekly_classes')).map(key));
  const shifts = []; const kept = []; const unknown = [];
  for (const [name, list] of Object.entries(patterns)) {
    const coach = byName.get(name.trim().toUpperCase());
    if (!coach) { unknown.push(name); continue; }
    if (coach.has) { kept.push(coach.name); continue; }
    for (const [weekday, shift] of list) {
      if (!isWeekday(weekday) || !SHIFTS.includes(shift)) throw new HttpError(400, '班型資料不正確');
      shifts.push({ coach_id: coach.id, weekday, shift });
    }
  }
  const report = { classes: new Set(rows.map(key).filter((k) => !have.has(k))).size, already: rows.filter((r) => have.has(key(r))).length, shifts: shifts.length, kept, unknown, committed: Boolean(commit) };
  if (commit) {
    await db.batch([
      db.prep(INSERT, [JSON.stringify(rows)]),
      db.prep(`INSERT INTO coach_shift_patterns (coach_id, weekday, shift) SELECT j.value ->> 'coach_id', j.value ->> 'weekday', j.value ->> 'shift' FROM json_each(?) j WHERE true ON CONFLICT DO NOTHING`, [JSON.stringify(shifts)]),
    ]);
  }
  return report;
}
