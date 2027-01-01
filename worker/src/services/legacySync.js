// 「補上新資料」：把舊 Google 試算表裡系統還沒有的合約、上課紀錄、營收、會籍補進來，現有資料不覆蓋、不刪除。
// 分工：snapshot() 給瀏覽器比對用的現況（JSON 由 SQLite 組好，Worker 直接轉送）→ app/static/legacy-sync.mjs 算出差異
//       → applyPlan() 把差異放進同一個 batch 寫入。寫入前後都用 import_guard 檢查，不符就整批不生效。
import { HttpError } from '../lib/http.js';
import { toCents } from '../lib/money.js';
import { isDate } from '../lib/time.js';

const PAGE = 10_000;
const NOW = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
// 試跑之後如果有人新增了資料，這幾個數字就會變，寫入時擋下來請人重新試跑
const MARKS = {
  members: 'SELECT coalesce(max(id), 0) FROM members', contracts: 'SELECT coalesce(max(id), 0) FROM contracts',
  sessions: 'SELECT coalesce(max(id), 0) FROM contract_sessions', revenue: 'SELECT coalesce(max(id), 0) FROM revenue_details',
};

const PARTS = {
  contracts: `SELECT json_group_array(json_array(c.id, c.contract_no, c.course_type, c.purchase_date, c.total_sessions, c.used_sessions, c.status, coalesce(m.name, v.name),
      json((SELECT json_group_array(s.name) FROM contract_members cm JOIN members s ON s.id = cm.member_id WHERE cm.contract_id = c.id)), c.import_batch IS NOT NULL))
    FROM contracts c LEFT JOIN members m ON m.id = c.coach_id LEFT JOIN venue_rental_coaches v ON v.id = c.venue_coach_id`,
  members: "SELECT json_group_array(json_array(id, member_no, name, role, membership_start_date, membership_active_until, membership_card_no)) FROM members",
  venue_coaches: 'SELECT json_group_array(json_array(id, name)) FROM venue_rental_coaches',
  revenue: `SELECT json_group_array(json_array(r.entry_date, r.item_category, r.item_name, r.customer_name, coalesce(r.coach_name, m.name), r.payment_method, r.amount))
    FROM revenue_details r LEFT JOIN members m ON m.id = r.coach_id WHERE r.entry_date >= ?`,
};

/** 回傳 JSON 字串。sessions 分頁：{ rows, next }，next 是下一頁的起點（沒有下一頁是 null） */
export async function snapshot(db, part, { after = 0, since = '2000-01-01' } = {}) {
  if (part === 'marks') return JSON.stringify(await readMarks(db));
  if (part === 'sessions') {
    const row = await db.first(`SELECT json_group_array(json_array(contract_id, session_no, session_date, raw_value)) AS rows, count(*) AS n, max(id) AS last
      FROM (SELECT * FROM contract_sessions WHERE id > ? ORDER BY id LIMIT ${PAGE})`, after);
    return `{"rows":${row.rows},"next":${row.n === PAGE ? row.last : 'null'}}`;
  }
  if (!Object.hasOwn(PARTS, part)) throw new HttpError(404, '找不到這個項目');
  return db.value(PARTS[part], ...(part === 'revenue' ? [since] : []));
}

const readMarks = async (db) => {
  const row = await db.first(`SELECT ${Object.entries(MARKS).map(([k, q]) => `(${q}) AS ${k}`).join(', ')}`);
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
};

const bad = (msg) => { throw new HttpError(400, msg); };
const list = (v, name) => (Array.isArray(v) ? v : bad(`匯入內容不完整（${name}）`));
const id = (v) => Number.isInteger(v) && v > 0;
const CATEGORIES = ['service', 'venue_rental', 'membership', 'beverage', 'coaching', 'custom'];

function check(plan) {
  for (const k of ['students', 'venue_coaches', 'contracts', 'sessions', 'refunded', 'revenue', 'memberships']) list(plan?.[k], k);
  for (const k of Object.keys(MARKS)) if (!Number.isInteger(plan.marks?.[k])) bad('匯入內容不完整（marks）');
  const session = ([no, date]) => Number.isInteger(no) && no > 0 && (date === null || isDate(date));
  for (const c of plan.contracts) {
    if (!isDate(c.purchase_date) || !(c.unit_price >= 0) || !Number.isInteger(c.total_sessions) || !['active', 'refunded', 'free'].includes(c.status) || !['strength', 'pilates'].includes(c.course_type)
      || !list(c.students, 'students').length || !list(c.sessions, 'sessions').every(session) || !(id(c.coach_id) || id(c.venue_coach_id) || c.venue_name)) bad(`合約 ${c.contract_no} 的內容不正確`);
  }
  if (!plan.sessions.every(([cid, no, date]) => id(cid) && session([no, date]))) bad('上課紀錄的內容不正確');
  if (!plan.refunded.every(id)) bad('退費合約的內容不正確');
  for (const r of plan.revenue) if (!isDate(r.entry_date) || !CATEGORIES.includes(r.item_category) || !r.item_name || !r.payment_method || !Number.isFinite(r.amount)) bad(`營收 ${r.entry_date} 的內容不正確`);
  for (const m of plan.memberships) if (!(id(m.member) || plan.students.includes(m.member)) || !isDate(m.start) || !isDate(m.until)) bad('會籍的內容不正確');
}

export async function applyPlan(db, plan, { batch, adminId }) {
  check(plan);
  const maxNo = Number(await db.value("SELECT coalesce(max(CAST(substr(member_no, 3) AS INTEGER)), 0) FROM members WHERE member_no GLOB 'UF[0-9]*'"));
  const noOf = new Map(plan.students.map((name, i) => [name, `UF${String(maxNo + 1 + i).padStart(4, '0')}`]));
  const tag = (i) => `${batch}#${i}`;
  const who = (v) => (typeof v === 'number' ? [v, null] : [null, noOf.get(v) ?? bad(`找不到學員 ${v}`)]);

  const links = plan.contracts.flatMap((c, i) => c.students.map((s) => [tag(i), ...who(s)]));
  const sessions = [
    ...plan.sessions.map(([cid, no, date, raw]) => [cid, null, no, date, raw ?? null]),
    ...plan.contracts.flatMap((c, i) => c.sessions.map(([no, date, raw]) => [null, tag(i), no, date, raw ?? null])),
  ];
  const touched = [...new Set(plan.sessions.map(([cid]) => cid))];
  const revenue = plan.revenue.map((r) => [r.entry_date, r.item_category, r.item_name, r.coach_id ?? null, r.coach_name ?? null, r.customer_name ?? null, r.content ?? null, r.payment_method, r.amount,
    r.contract_id ?? null, Number.isInteger(r.contract_index) ? tag(r.contract_index) : null]);
  const sum = revenue.reduce((n, r) => n + toCents(r[8]), 0);

  const col = (n) => `json_extract(j.value, '$[${n}]')`;
  const put = (sql, rows, ...more) => db.prep(sql, [JSON.stringify(rows), ...more]);
  const cid = (idCol, tagCol) => `coalesce(${col(idCol)}, (SELECT id FROM contracts WHERE import_batch = ${col(tagCol)}))`;
  const mid = (idCol, noCol) => `coalesce(${col(idCol)}, (SELECT id FROM members WHERE member_no = ${col(noCol)}))`;
  const statements = [
    db.prep(`INSERT INTO import_guard (ok) SELECT ${Object.entries(MARKS).map(([, q]) => `(${q}) = ?`).join(' AND ')}`, Object.keys(MARKS).map((k) => plan.marks[k])),
    put('INSERT INTO venue_rental_coaches (name, is_active, import_batch) SELECT j.value, 1, ?2 FROM json_each(?1) j WHERE true', plan.venue_coaches, batch),
    put(`INSERT INTO members (member_no, name, role, is_active, import_batch) SELECT ${col(0)}, ${col(1)}, 'student', 1, ?2 FROM json_each(?1) j WHERE true`, [...noOf].map(([name, no]) => [no, name]), batch),
    put(`INSERT INTO contracts (contract_no, coach_id, venue_coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions, status, note, import_batch)
      SELECT ${col(0)}, ${col(1)}, coalesce(${col(2)}, (SELECT max(id) FROM venue_rental_coaches WHERE import_batch = ?2 AND name = ${col(3)})), ${col(4)}, ${col(5)}, ${col(6)}, ${col(7)}, ${col(8)}, ${col(9)}, ${col(10)}, ${col(11)}
      FROM json_each(?1) j WHERE true`,
    plan.contracts.map((c, i) => [c.contract_no, c.coach_id ?? null, c.venue_coach_id ?? null, c.venue_name ?? null, c.course_type, c.purchase_date, c.unit_price, c.total_sessions, Math.min(c.sessions.length, c.total_sessions), c.status, c.note ?? null, tag(i)]), batch),
    put(`INSERT INTO contract_members (contract_id, member_id) SELECT ${cid(9, 0)}, ${mid(1, 2)} FROM json_each(?1) j WHERE true`, links),
    put(`INSERT INTO contract_sessions (contract_id, session_no, session_date, raw_value, import_batch) SELECT ${cid(0, 1)}, ${col(2)}, ${col(3)}, ${col(4)}, ?2 FROM json_each(?1) j WHERE true`, sessions, batch),
    // 已上堂數：只往上補到「實際有紀錄的堂數」，有人在系統裡手動改成更多的不會被改回來
    put(`UPDATE contracts SET used_sessions = max(used_sessions, min(total_sessions, (SELECT count(*) FROM contract_sessions s WHERE s.contract_id = contracts.id))), updated_at = ${NOW}
      WHERE id IN (SELECT value FROM json_each(?1))`, touched),
    put(`UPDATE contracts SET status = 'refunded', updated_at = ${NOW} WHERE status = 'active' AND id IN (SELECT value FROM json_each(?1))`, plan.refunded),
    put(`INSERT INTO revenue_details (entry_date, item_category, item_name, coach_id, coach_name, customer_name, content, payment_method, amount, contract_id, entered_by_id, import_batch)
      SELECT ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map(col).join(', ')}, ${cid(9, 10)}, ?2, ?3 FROM json_each(?1) j WHERE true`, revenue, adminId, batch),
    put(`UPDATE members SET membership_start_date = p.s, membership_active_until = p.u, membership_card_no = coalesce(membership_card_no, p.c), updated_at = ${NOW}
      FROM (SELECT ${mid(0, 1)} AS id, ${col(2)} AS s, ${col(3)} AS u, ${col(4)} AS c, ${col(5)} AS was FROM json_each(?1) j) p WHERE members.id = p.id AND members.membership_active_until IS p.was`,
    plan.memberships.map((m) => [...who(m.member), m.start, m.until, m.card ?? null, m.before ?? null])),
    put(`INSERT INTO import_guard (ok) SELECT count(*) = json_array_length(?1) FROM json_each(?1) j JOIN members m ON m.id = ${mid(0, 1)} AND m.membership_active_until = ${col(2)}`, plan.memberships.map((m) => [...who(m.member), m.until])),
    db.prep('UPDATE contracts SET import_batch = ? WHERE import_batch LIKE ?', [batch, `${batch}#%`]),
    db.prep(`INSERT INTO import_guard (ok) SELECT (SELECT count(*) FROM contracts WHERE import_batch = ?1) = ?2 AND (SELECT count(*) FROM contract_sessions WHERE import_batch = ?1) = ?3
      AND (SELECT count(*) FROM members WHERE import_batch = ?1) = ?4 AND (SELECT count(*) FROM revenue_details WHERE import_batch = ?1) = ?5
      AND (SELECT coalesce(CAST(round(sum(amount * 100)) AS INTEGER), 0) FROM revenue_details WHERE import_batch = ?1) = ?6`, [batch, plan.contracts.length, sessions.length, plan.students.length, revenue.length, sum]),
    db.prep('DELETE FROM import_guard'),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    if (/CHECK constraint failed: *(ok|import_guard)/.test(error.message)) bad('系統資料在試跑之後有變動（或寫入後比對不符），這次沒有寫入任何資料。請重新試跑一次。');
    console.error('[legacy-sync] 匯入失敗', error);
    bad(`匯入失敗，沒有寫入任何資料：${error.message}`);
  }
  return { batch, contracts: plan.contracts.length, sessions: sessions.length, students: plan.students.length, revenue: revenue.length, revenue_sum: sum / 100, refunded: plan.refunded.length, memberships: plan.memberships.length };
}
