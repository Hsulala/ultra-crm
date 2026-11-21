// 教練簽到（扣堂、退堂）與場租學生票券（櫃檯掃卡扣票）的自動測試。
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

test('教練簽到：今天的學生、簽到扣 1 堂並記日期、重複送出不重複扣、改回去會退堂', async () => {
  const { sql, liff, used } = setup();
  setClock(() => NOON);
  try {
    const list = await liff('line-nick', '/api/liff/signin/today');
    assert.equal(list.status, 200);
    assert.equal(list.data.items.length, 2);
    assert.deepEqual(list.data.items[0].student_names, ['丙學員']);
    assert.equal(list.data.items[0].remaining_sessions, 3);

    const first = list.data.items[0].booking_id;
    const sign = (id, status, line = 'line-nick') => liff(line, `/api/liff/signin/${id}`, { method: 'POST', json: { status } });
    const ok = await sign(first, 'completed');
    assert.equal(ok.status, 200);
    assert.equal(ok.data.status, 'completed');
    assert.equal(ok.data.remaining_sessions, 2);
    assert.equal(used(1), 1);
    assert.deepEqual({ ...sql.prepare('SELECT session_no, session_date, booking_id FROM contract_sessions').get() }, { session_no: 1, session_date: '2026-10-27', booking_id: first });

    assert.equal((await sign(first, 'completed')).status, 200); // 重複送出
    assert.equal(used(1), 1);
    assert.equal(sql.prepare('SELECT count(*) n FROM contract_sessions').get().n, 1);

    assert.equal((await sign(first, 'no_show')).data.status, 'no_show'); // 簽錯改成未到：退堂
    assert.equal(used(1), 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM contract_sessions').get().n, 0);
    assert.equal((await sign(first, 'completed')).data.remaining_sessions, 2);
    assert.equal((await sign(first, 'booked')).data.status, 'booked');
    assert.equal(used(1), 0);

    assert.equal((await sign(first, 'bogus')).status, 400);
    assert.equal((await sign(first, 'completed', 'line-yoko')).status, 403); // 別人的學生
    assert.equal((await sign(first, 'completed', 'line-3')).status, 403); // 學員不是教練
  } finally { setClock(null); }
});

test('教練簽到：堂數用完不能再簽、狀態不變；已取消的課不能簽、也不會列出', async () => {
  const { sql, liff, used } = setup();
  setClock(() => NOON);
  try {
    sql.exec('UPDATE contracts SET used_sessions = 3 WHERE id = 1');
    const r = await liff('line-nick', '/api/liff/signin/1', { method: 'POST', json: { status: 'completed' } });
    assert.equal(r.status, 400);
    assert.match(r.data.detail, /沒有剩餘堂數/);
    assert.equal(sql.prepare('SELECT status FROM bookings WHERE id = 1').get().status, 'booked');
    assert.equal(used(1), 3);
    sql.exec("UPDATE bookings SET status = 'cancelled' WHERE id = 2");
    assert.equal((await liff('line-nick', '/api/liff/signin/2', { method: 'POST', json: { status: 'completed' } })).status, 400);
    assert.equal((await liff('line-nick', '/api/liff/signin/today')).data.items.length, 1);
  } finally { setClock(null); }
});

test('學員看歷年上課日期：只看得到自己合約的', async () => {
  const { liff } = setup();
  setClock(() => NOON);
  try {
    await liff('line-nick', '/api/liff/signin/1', { method: 'POST', json: { status: 'completed' } });
    const mine = await liff('line-3', '/api/liff/contracts/1/sessions');
    assert.deepEqual(mine.data, [{ session_no: 1, session_date: '2026-10-27' }]);
    assert.equal((await liff('line-4', '/api/liff/contracts/1/sessions')).status, 404);
  } finally { setClock(null); }
});

test('場租學生：會員卡有 QR（沒有會籍也一樣）；櫃檯掃卡扣 1 張票，同一天不重複扣，隔天再扣', async () => {
  const { sql, call, login, liff, used } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    const card = (await liff('line-v', '/api/liff/membership-card')).data;
    assert.equal(card.venue, true);
    assert.equal(card.ticket_remaining, 3);
    const token = async () => (await liff('line-v', '/api/liff/membership-card/qr')).data.token;
    assert.ok(await token());

    const scan1 = await call('POST', '/admin/checkin/scan', { json: { token: await token() } });
    assert.equal(scan1.status, 200);
    assert.equal(scan1.data.ticket.charged, true);
    assert.equal(scan1.data.ticket.remaining, 2);
    assert.equal(used(2), 1);
    assert.equal(sql.prepare('SELECT session_date, checkin_id FROM contract_sessions WHERE contract_id = 2').all().length, 1);

    const dup = await call('POST', '/admin/checkin/scan', { json: { token: await token() } }); // 10 分鐘內
    assert.equal(dup.data.duplicate, true);
    assert.equal(used(2), 1);

    setClock(() => NOON + 3600_000); // 同一天晚一點再入場：不再扣
    const again = await call('POST', '/admin/checkin/scan', { json: { token: await token() } });
    assert.equal(again.data.duplicate, false);
    assert.equal(again.data.ticket.charged, false);
    assert.equal(again.data.ticket.used_today, true);
    assert.equal(used(2), 1);

    setClock(() => NOON + DAY); // 隔天：再扣 1 張
    const next = await call('POST', '/admin/checkin/scan', { json: { token: await token() } });
    assert.equal(next.data.ticket.charged, true);
    assert.equal(next.data.ticket.remaining, 1);
    assert.equal((await liff('line-v', '/api/liff/contracts/2/sessions')).data.length, 2);
  } finally { setClock(null); }
});

test('場租學生：票用完照樣記錄但標紅、不扣；店長刪掉入場紀錄會把票退回去', async () => {
  const { sql, call, login, liff, used } = setup();
  setClock(() => NOON);
  try {
    sql.exec('UPDATE contracts SET used_sessions = 3 WHERE id = 2');
    await login('desk');
    const token = (await liff('line-v', '/api/liff/membership-card/qr')).data.token;
    const none = await call('POST', '/admin/checkin/scan', { json: { token } });
    assert.equal(none.status, 200);
    assert.equal(none.data.membership.active, false);
    assert.equal(none.data.ticket.ok, false);
    assert.equal(none.data.ticket.charged, false);
    assert.equal(used(2), 3);
    assert.equal(sql.prepare('SELECT membership_ok m FROM checkins').get().m, 0);

    // 加買票、隔天入場，再由店長刪除這筆：票退回
    sql.exec('UPDATE contracts SET total_sessions = 5 WHERE id = 2');
    setClock(() => NOON + DAY);
    const t2 = (await liff('line-v', '/api/liff/membership-card/qr')).data.token;
    const ok = await call('POST', '/admin/checkin/scan', { json: { token: t2 } });
    assert.equal(ok.data.ticket.charged, true);
    assert.equal(used(2), 4);
    const id = sql.prepare('SELECT id FROM checkins WHERE contract_id IS NOT NULL').get().id;
    await login('boss');
    assert.equal((await call('POST', `/admin/checkin/${id}/delete`)).status, 200);
    assert.equal(used(2), 3);
    assert.equal(sql.prepare('SELECT count(*) n FROM contract_sessions WHERE checkin_id = ?').get(id).n, 0);
  } finally { setClock(null); }
});

test('場租學生可以產生綁定碼並綁定 LINE（原本不開放）', async () => {
  const { sql, call, login } = setup();
  sql.exec("UPDATE members SET line_user_id = NULL WHERE member_no = 'UF0003'");
  await login('boss');
  const id = sql.prepare("SELECT id FROM members WHERE member_no = 'UF0003'").get().id;
  const code = await call('POST', `/admin/members/${id}/binding-code`);
  assert.equal(code.status, 200, code.text);
  assert.ok(code.data.code);
});

test('簽到後仍占用時段、留在後台看板；已簽到的不能直接取消，改回未簽後才能取消', async () => {
  const { sql, call, login, liff, used } = setup();
  setClock(() => NOON);
  try {
    await login('boss');
    await liff('line-nick', '/api/liff/signin/1', { method: 'POST', json: { status: 'completed' } });
    // 看板（總覽頁的當天網格）還看得到已簽到的那堂
    const page = await call('GET', '/admin/?d=2026-10-27');
    assert.equal(page.status, 200);
    assert.match(page.text, /grid-done/);
    // 同一教練同一時段不能再約
    const dup = await call('POST', '/admin/bookings', { json: { contract_id: 1, coach_id: 1, slot_date: '2026-10-27', slot_start_time: '10:00', area: 'strength' } });
    assert.equal(dup.status, 400, dup.text);
    // 已簽到不能直接取消
    const cancel = await call('POST', '/admin/bookings/1/cancel');
    assert.equal(cancel.status, 400);
    assert.match(cancel.data.detail, /已經簽到/);
    assert.equal(used(1), 1);
    // 改回未簽（退堂）後就能取消
    await liff('line-nick', '/api/liff/signin/1', { method: 'POST', json: { status: 'booked' } });
    assert.equal((await call('POST', '/admin/bookings/1/cancel')).status, 200);
    assert.equal(used(1), 0);
    assert.equal(sql.prepare('SELECT status s FROM bookings WHERE id = 1').get().s, 'cancelled');
  } finally { setClock(null); }
});
