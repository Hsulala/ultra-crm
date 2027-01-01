// 教練排班（固定班型、例外）、每週重複約課、只列有空時段、簽到後約下一堂、當日列印頁的自動測試。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const NOON = Date.parse('2026-10-27T04:00:00Z'); // 台北 12:00
const DAY = 24 * 3600_000;

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('desk', '${HASH}', 'front_desk'), ('boss', '${HASH}', 'manager')`);
  // 教練 1、2（已綁 LINE）；學員 3、4；場租學生 5
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'line-nick'), ('C2', 'YOKO', 'coach', 'line-yoko'),
    ('UF0001', '丙學員', 'student', 'line-3'), ('UF0002', '丁學員', 'student', 'line-4'), ('UF0003', '場租生', 'student', 'line-v')`);
  sql.exec("INSERT INTO venue_rental_coaches (name) VALUES ('ELSA')");
  // 合約 1：NICK 的 3 堂；合約 2：場租教練 ELSA 的 3 張票（場租生）
  sql.exec(`INSERT INTO contracts (contract_no, coach_id, venue_coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions) VALUES
    ('A1', 1, NULL, 'strength', '2026-10-01', 1000, 3, 0), ('V1', NULL, 1, 'pilates', '2026-10-01', 1000, 3, 0)`);
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (2, 5)');
  sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2026-10-27', '10:00:00', 'strength'), (1, 1, '2026-10-27', '11:00:00', 'strength')");
  let cookie = '';
  const call = async (method, path, { json, form, headers = {} } = {}) => {
    const h = { ...headers, ...(cookie ? { cookie } : {}) };
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: h, body, redirect: 'manual' }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/i.test(set) ? '' : set.split(';')[0];
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: res.status, text, data };
  };
  const login = (username) => call('POST', '/admin/login', { form: { username, password: 'legacy-pass-1' } });
  const liff = (line, path, opt = {}) => call(opt.method ?? 'GET', path, { ...opt, headers: { 'X-Dev-Line-User-Id': line } });
  const used = (id) => sql.prepare('SELECT used_sessions n FROM contracts WHERE id = ?').get(id).n;
  return { sql, call, login, liff, used };
}



test('固定班型：存一次、每月自動帶入，例外從當天扣掉；別人看不到、學員不能用', async () => {
  const { liff } = setup();
  const put = (line, entries) => liff(line, '/api/liff/schedule/pattern', { method: 'PUT', json: { entries } });
  assert.equal((await put('line-nick', [{ weekday: 0, shift: 'morning' }, { weekday: 2, shift: 'evening' }, { weekday: 2, shift: 'evening' }])).data.count, 2);
  assert.equal((await put('line-nick', [{ weekday: 9, shift: 'morning' }])).status, 400);
  assert.equal((await put('line-nick', [{ weekday: 1, shift: 'night' }])).status, 400);
  assert.equal((await put('line-3', [])).status, 403);
  assert.deepEqual((await liff('line-nick', '/api/liff/schedule/pattern')).data, [{ weekday: 0, shift: 'morning' }, { weekday: 2, shift: 'evening' }]);
  assert.deepEqual((await liff('line-yoko', '/api/liff/schedule/pattern')).data, []);

  // 2026-11：週一 = 2、9、16、23、30；週三 = 4、11、18、25
  let month = (await liff('line-nick', '/api/liff/schedule/mine?year=2026&month=11')).data;
  assert.deepEqual(month.days['2026-11-02'], ['morning']);
  assert.deepEqual(month.days['2026-11-04'], ['evening']);
  assert.deepEqual(month.days['2026-11-03'], []);
  // 沒有設班型的教練：預設每天三班都能上
  assert.deepEqual((await liff('line-yoko', '/api/liff/schedule/mine?year=2026&month=11')).data.days['2026-11-03'], ['morning', 'afternoon', 'evening']);

  // 例外：11/9 整天不能上（三班）、11/4 只有晚班不能上
  const entries = [...['morning', 'afternoon', 'evening'].map((shift) => ({ unavailable_date: '2026-11-09', shift })), { unavailable_date: '2026-11-04', shift: 'evening', note: '看牙' }];
  assert.equal((await liff('line-nick', '/api/liff/schedule/unavailability', { method: 'POST', json: { target_month: '2026-11-01', entries } })).data.count, 4);
  month = (await liff('line-nick', '/api/liff/schedule/mine?year=2026&month=11')).data;
  assert.deepEqual(month.days['2026-11-09'], []);
  assert.deepEqual(month.days['2026-11-04'], []);
  assert.deepEqual(month.days['2026-11-02'], ['morning']);
  assert.equal(month.unavailable.find((u) => u.note === '看牙').unavailable_date, '2026-11-04');
});

test('排班頁看得到店長發布後的班表（草稿不會出現），後台排班頁看得到教練可上的班', async () => {
  const { sql, liff, login, call } = setup();
  sql.exec(`INSERT INTO schedules (work_date, shift, coach_id, status) VALUES ('2026-11-02', 'morning', 1, 'published'), ('2026-11-02', 'evening', 2, 'published'), ('2026-11-03', 'morning', 1, 'draft')`);
  const r = (await liff('line-nick', '/api/liff/schedule/mine?year=2026&month=11')).data;
  assert.deepEqual(r.published.sort((a, b) => b.shift.localeCompare(a.shift)).map((x) => [x.work_date, x.shift, x.coach_name, x.mine]), [['2026-11-02', 'morning', 'NICK', true], ['2026-11-02', 'evening', 'YOKO', false]]);
  assert.equal((await liff('line-nick', '/api/liff/schedule/mine?year=2026&month=13')).status, 422);
  await login('boss');
  const page = await call('GET', '/admin/schedule/page?year=2026&month=11');
  assert.equal(page.status, 200);
  assert.match(page.text, /AVAILABILITY/);
  assert.match(page.text, /"2026-11-03"/);
});

test('每週重複約課：撞到的那幾週回報、其餘照建；週數受限於剩餘堂數', async () => {
  const { sql, liff } = setup();
  setClock(() => NOON);
  try {
    // YOKO 的另一位學生已經占了 11/4 10:00 —— 但 NICK 的時段是 NICK 自己的，所以用 NICK 自己被占：直接插一筆 NICK 的其他預約
    sql.exec("INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions) VALUES ('A2', 1, 'strength', '2026-10-01', 1000, 5, 0)");
    sql.exec("INSERT INTO contract_members (contract_id, member_id) VALUES (3, 4)");
    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 3, '2026-11-04', '15:00:00', 'strength')");
    // 合約 1 剩 3 堂、今天已經約了 2 堂 → 會超過，教練確認過（allow_over）才約得成
    const book = (json) => liff('line-nick', '/api/liff/bookings', { method: 'POST', json: { coach_id: 1, contract_id: 1, area: 'strength', slot_start_time: '15:00:00', allow_over: true, ...json } });
    const r = await book({ slot_date: '2026-10-28', repeat_weeks: 3 }); // 10/28、11/4（撞）、11/11；合約 1 剩 3 堂
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.created.map((b) => b.slot_date), ['2026-10-28', '2026-11-11']);
    assert.deepEqual(r.data.conflicts.map((x) => x.slot_date), ['2026-11-04']);
    assert.match(r.data.conflicts[0].reason, /已經有其他預約/);
    assert.equal(sql.prepare("SELECT count(*) n FROM bookings WHERE contract_id = 1 AND slot_start_time = '15:00:00'").get().n, 2);

    assert.equal((await book({ slot_date: '2026-12-02', repeat_weeks: 4 })).status, 400); // 只剩 3 堂
    assert.equal((await book({ slot_date: '2026-12-02', repeat_weeks: 0 })).status, 400);
    const none = await book({ slot_date: '2026-11-04', repeat_weeks: 1 }); // 單次維持原本格式與錯誤
    assert.equal(none.status, 400);
    const single = await book({ slot_date: '2026-12-02' });
    assert.equal(single.status, 200);
    assert.equal(single.data.slot_date, '2026-12-02');
    assert.equal(single.data.created, undefined);
  } finally { setClock(null); }
});

test('每週重複約皮拉提斯：名額滿的那週回報', async () => {
  const { sql, liff } = setup();
  setClock(() => NOON);
  try {
    // 11/4 10:00 已有兩個 1對2（共 4 個名額）：場租教練 ELSA 的合約 2（場租生＋丁）與 YOKO 的合約 3（丙＋丁）
    sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (2, 4)');
    sql.exec("INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions) VALUES ('P2', 2, 'pilates', '2026-10-01', 1000, 5, 0)");
    sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (3, 3), (3, 4)');
    sql.exec("INSERT INTO bookings (venue_coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 2, '2026-11-04', '10:00:00', 'pilates')");
    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (2, 3, '2026-11-04', '10:00:00', 'pilates')");
    const r = await liff('line-nick', '/api/liff/bookings', { method: 'POST', json: { coach_id: 1, contract_id: 1, area: 'pilates', slot_date: '2026-10-28', slot_start_time: '10:00:00', repeat_weeks: 3, allow_over: true } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.created.map((b) => b.slot_date), ['2026-10-28', '2026-11-11']);
    assert.deepEqual(r.data.conflicts.map((x) => x.slot_date), ['2026-11-04']);
    assert.match(r.data.conflicts[0].reason, /名額已滿/);
  } finally { setClock(null); }
});

test('約課只列有空的時段：沒被占用、皮拉提斯名額夠；有沒有排班、發布班表都不影響', async () => {
  const { sql, liff } = setup();
  setClock(() => NOON);
  try {
    const slots = async (q) => (await liff('line-nick', `/api/liff/bookings/available-slots?${q}`)).data;
    let r = await slots('date=2026-11-10');
    assert.equal(r.slots.length, 16);

    sql.exec("INSERT INTO schedules (work_date, shift, coach_id, status) VALUES ('2026-11-10', 'morning', 1, 'published'), ('2026-11-10', 'evening', 2, 'published'), ('2026-11-11', 'afternoon', 1, 'draft')");
    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2026-11-10', '10:00:00', 'strength')");
    sql.exec("INSERT INTO trial_bookings (coach_id, area, slot_date, slot_start_time, customer_name, fee) VALUES (1, 'strength', '2026-11-10', '11:00:00', '體驗者', 500)");
    r = await slots('date=2026-11-10');
    const all = Array.from({ length: 16 }, (_, i) => `${String(7 + i).padStart(2, '0')}:00`);
    assert.deepEqual(r.slots, all.filter((t) => t !== '10:00' && t !== '11:00')); // 只少掉被占的 10、11 點，班別以外的時段照樣列
    assert.deepEqual((await slots('date=2026-11-11')).slots, all); // 班表是草稿
    assert.deepEqual((await slots('date=2026-11-12')).slots, all); // 整月已發布，但這天沒有他的班
    assert.equal((await liff('line-nick', '/api/liff/bookings', { method: 'POST', json: { coach_id: 1, contract_id: 1, slot_date: '2026-11-12', slot_start_time: '20:00:00', area: 'strength', allow_over: true } })).status, 200);
    assert.deepEqual((await slots('date=2026-10-20')).slots, []); // 過去的日期

    // 皮拉提斯：12:00 已經 4 個名額（兩個 1對2）→ 不列
    sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (2, 4)');
    sql.exec("INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions) VALUES ('P2', 2, 'pilates', '2026-10-01', 1000, 5, 0)");
    sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (3, 3), (3, 4)');
    sql.exec("INSERT INTO bookings (venue_coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 2, '2026-11-10', '12:00:00', 'pilates')");
    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (2, 3, '2026-11-10', '12:00:00', 'pilates')");
    assert.deepEqual((await slots('date=2026-11-10&area=pilates')).slots, all.filter((t) => !['10:00', '11:00', '12:00'].includes(t)));
    assert.ok((await slots('date=2026-11-10&area=strength')).slots.includes('12:00'));

    assert.equal((await liff('line-3', '/api/liff/bookings/available-slots?date=2026-11-10')).status, 403);
    assert.equal((await liff('line-nick', '/api/liff/bookings/available-slots')).status, 422);
  } finally { setClock(null); }
});

test('簽到後約下一堂：下週同一時段、重複點不會多約、撞到會說明、不能幫別人的學生約', async () => {
  const { sql, liff } = setup();
  setClock(() => NOON);
  try {
    const next = (id, line = 'line-nick') => liff(line, `/api/liff/bookings/${id}/next`, { method: 'POST' });
    const r = await next(1);
    assert.equal(r.status, 200);
    assert.equal(r.data.slot_date, '2026-11-03');
    assert.equal(r.data.slot_start_time, '10:00:00');
    assert.equal(r.data.contract_id, 1);
    assert.equal(r.data.already, false);
    const again = await next(1);
    assert.equal(again.data.already, true);
    assert.equal(again.data.id, r.data.id);
    assert.equal(sql.prepare("SELECT count(*) n FROM bookings WHERE slot_date = '2026-11-03'").get().n, 1);

    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 2, '2026-11-03', '11:00:00', 'strength')");
    const clash = await next(2); // 預約 2（11:00）下週已被別人占
    assert.equal(clash.status, 400);
    assert.match(clash.data.detail, /已經有其他預約/);
    assert.equal((await next(1, 'line-yoko')).status, 403);
    assert.equal((await next(999)).status, 404);
    assert.equal((await next(1, 'line-3')).status, 403);
  } finally { setClock(null); }
});

test('後台當日列印頁：班別、每堂課（時間、學員、課程、簽到狀態）', async () => {
  const { sql, liff, login, call } = setup();
  setClock(() => NOON);
  try {
    sql.exec("INSERT INTO schedules (work_date, shift, coach_id, status) VALUES ('2026-10-27', 'morning', 1, 'published'), ('2026-10-27', 'evening', 2, 'draft')");
    sql.exec("INSERT INTO schedules (work_date, shift, admin_user_id, status) VALUES ('2026-10-27', 'morning', 1, 'draft')");
    await liff('line-nick', '/api/liff/signin/1', { method: 'POST', json: { status: 'completed' } });
    assert.notEqual((await call('GET', '/admin/day/print')).status, 200);
    await login('boss');
    const page = await call('GET', '/admin/day/print');
    assert.equal(page.status, 200);
    assert.match(page.text, /2026-10-27（週二）/);
    assert.match(page.text, /NICK（教練）/);
    assert.match(page.text, /YOKO（教練）/);
    assert.match(page.text, /desk/); // 櫃檯班
    assert.match(page.text, /window\.print\(\)/);
    assert.match(page.text, /共 2 堂/);
    assert.match(page.text, /<b>10:00<\/b>[\s\S]*?重訓[\s\S]*?NICK[\s\S]*?丙學員[\s\S]*?已簽到/);
    assert.match(page.text, /<b>11:00<\/b>[\s\S]*?未簽/);
    assert.equal((await call('GET', '/admin/day/print?d=2026-10-28')).text.includes('今天沒有排課'), true);
    assert.equal((await call('GET', '/admin/day/print?d=bogus')).status, 422);
  } finally { setClock(null); }
});

test('教練在 LINE 取消／改期自己的預約：只能動自己的、簽到過的不行、改期約不成舊的不動', async () => {
  const { sql, liff } = setup();
  setClock(() => NOON);
  try {
    const cancel = (id, line = 'line-nick') => liff(line, `/api/liff/bookings/${id}/cancel`, { method: 'POST' });
    const move = (id, json, line = 'line-nick') => liff(line, `/api/liff/bookings/${id}/reschedule`, { method: 'POST', json });
    const status = (id) => sql.prepare('SELECT status s FROM bookings WHERE id = ?').get(id).s;

    // 改期：預約 1（10/27 10:00）→ 10/28 15:00，舊的取消、新的建好
    const m = await move(1, { slot_date: '2026-10-28', slot_start_time: '15:00:00' });
    assert.equal(m.status, 200);
    assert.equal(m.data.slot_date, '2026-10-28');
    assert.equal(m.data.contract_id, 1);
    assert.equal(status(1), 'cancelled');
    // 改期撞到（預約 2 在 10/27 11:00；把新預約挪過去）→ 失敗、新預約原封不動
    const clash = await move(m.data.id, { slot_date: '2026-10-27', slot_start_time: '11:00:00' });
    assert.equal(clash.status, 400);
    assert.match(clash.data.detail, /已經有其他預約/);
    assert.equal(status(m.data.id), 'booked');
    assert.equal((await move(m.data.id, { slot_date: '2026-10-28', slot_start_time: '15:00:00' })).status, 400); // 跟原本一樣
    assert.equal((await move(m.data.id, { slot_date: '2026-10-29', slot_start_time: '15:00:00' }, 'line-yoko')).status, 403);
    assert.equal((await move(m.data.id, { slot_date: '2026-10-29', slot_start_time: '15:00:00' }, 'line-3')).status, 403);
    assert.equal((await move(999, { slot_date: '2026-10-29', slot_start_time: '15:00:00' })).status, 404);

    // 取消：別人的不行、已簽到的不行
    assert.equal((await cancel(2, 'line-yoko')).status, 403);
    assert.equal((await cancel(2, 'line-3')).status, 403);
    sql.exec("UPDATE bookings SET status = 'completed' WHERE id = 2");
    const done = await cancel(2);
    assert.equal(done.status, 400);
    assert.match(done.data.detail, /已經簽到/);
    assert.equal((await move(2, { slot_date: '2026-10-30', slot_start_time: '10:00:00' })).status, 400);
    sql.exec("UPDATE bookings SET status = 'booked' WHERE id = 2");
    assert.equal((await cancel(2)).status, 200);
    assert.equal(status(2), 'cancelled');
    assert.equal((await cancel(999)).status, 404);
  } finally { setClock(null); }
});

test('約課頁的合約清單帶「已約未上堂數」與最近約課日', async () => {
  const { liff } = setup();
  setClock(() => NOON);
  try {
    const list = (await liff('line-nick', '/api/liff/class-records/active-contracts')).data;
    const c1 = list.find((x) => x.contract_id === 1);
    assert.equal(c1.upcoming_booked, 2); // 10/27 兩筆，今天（10/27）起算
    assert.equal(c1.last_booked_date, '2026-10-27');
    assert.equal(c1.remaining_sessions, 3);
    await liff('line-nick', '/api/liff/bookings/1/cancel', { method: 'POST' });
    assert.equal((await liff('line-nick', '/api/liff/class-records/active-contracts')).data.find((x) => x.contract_id === 1).upcoming_booked, 1);
  } finally { setClock(null); }
});
