// 手機巡檢修正：範圍外時段的課看得到、不能排班的人看不到編輯按鈕、登記時間用台灣時間
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
function setup() {
  const binding = createSqliteBinding();
  const sql = binding.sqlite;
  sql.exec(migrationsSql());
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('boss', '${HASH}', 'manager', NULL), ('kai', '${HASH}', 'coach', NULL)`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach'), ('UF0001', '晚課學員', 'student')");
  sql.exec("INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions) VALUES ('K1', 1, 'strength', '2027-01-01', 1500, 10, 0)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 2)');
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const login = async (username) => {
    const r = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', body: new URLSearchParams({ username, password: 'legacy-pass-1' }), redirect: 'manual' }), env);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (path) => (await app.fetch(new Request(`http://ultra.test${path}`, { headers: { cookie } }), env)).text();
  };
  return { sql, login };
}

test('約在 08:00～21:00 以外的課，總覽與列印都看得到；平常不多列', async () => {
  const { sql, login } = setup();
  sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2027-02-01', '22:00:00', 'strength')");
  const page = await login('boss');
  const day = await page('/admin/?d=2027-02-01');
  assert.match(day, /id="cell-1-22"/);
  assert.match(day, /class="grid-booking">\s*晚課學員/);
  assert.match(await page('/admin/day/print?d=2027-02-01'), /22:00[\s\S]*晚課學員/);
  assert.doesNotMatch(await page('/admin/?d=2027-02-02'), /id="cell-1-22"/);
});

test('排班頁：店長可以編輯，教練只能看', async () => {
  const { login } = setup();
  const boss = await (await login('boss'))('/admin/schedule/page');
  const coach = await (await login('kai'))('/admin/schedule/page');
  assert.match(boss, /發布本月班表<\/button>/);
  assert.match(boss, /CAN_EDIT = true/);
  assert.match(boss, /class="cal-table"/);
  assert.match(boss, /id="day-peek"/);
  assert.doesNotMatch(coach, /發布本月班表<\/button>/);
  assert.match(coach, /CAN_EDIT = false/);
});

test('待核對登記的時間是台灣時間', async () => {
  const { sql, login } = setup();
  sql.exec("INSERT INTO line_profiles (line_user_id, name, phone, created_at) VALUES ('U1', '訪客', '0911222333', '2027-01-01T12:40:00.000000Z')");
  assert.match(await (await login('boss'))('/admin/members/page'), /2027-01-01 20:40/);
});
