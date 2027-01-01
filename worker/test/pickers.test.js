// 約課可搜尋的選單資料（場租教練 → 還有堂數的學生）、匯款的末五碼與備註。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
async function setup() {
  const binding = createSqliteBinding();
  const sql = binding.sqlite;
  sql.exec(migrationsSql());
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('desk', '${HASH}', 'front_desk')`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach'), ('S1', '王甲', 'student'), ('S2', '陳乙', 'student'), ('S3', '林丙', 'student')");
  sql.exec("INSERT INTO venue_rental_coaches (name, is_active) VALUES ('ELSA', 1), ('RITA', 1), ('離職', 0)");
  const add = (venue, type, used, total, status, expiry, ...who) => {
    const id = Number(sql.prepare("INSERT INTO contracts (contract_no, venue_coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions, status, expiry_date) VALUES ('x', ?, ?, '2026-12-01', 1, ?, ?, ?, ?)").run(venue, type, total, used, status, expiry).lastInsertRowid);
    for (const m of who) sql.prepare('INSERT INTO contract_members (contract_id, member_id) VALUES (?, ?)').run(id, m);
  };
  add(1, 'strength', 3, 10, 'active', null, 2); add(1, 'strength', 0, 5, 'active', '2027-01-01', 2); // 同一個人兩份：7 + 5
  add(1, 'strength', 1, 10, 'active', null, 3, 2); // 1對2
  add(1, 'strength', 10, 10, 'active', null, 4); add(1, 'strength', 0, 10, 'refunded', null, 4); add(1, 'strength', 0, 10, 'active', '2026-12-31', 4); // 用完、退費、過期
  add(1, 'pilates', 0, 10, 'active', null, 4); add(3, 'strength', 0, 10, 'active', null, 4);
  add(2, 'strength', 0, 2, 'active', null, 4);
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const r = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', body: new URLSearchParams({ username: 'desk', password: 'legacy-pass-1' }), redirect: 'manual' }), env);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const call = async (path, json) => {
    const res = await app.fetch(new Request(`http://ultra.test${path}`, json === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(json) }), env);
    const text = await res.text();
    return { status: res.status, text, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
  };
  return { call, sql, env, cookie };
}

test('場租約課選學生：只列還有堂數、沒過期沒退費的重訓學生，同一人加總，1對2 帶人數', async () => {
  setClock(() => Date.parse('2027-01-01T04:00:00Z'));
  try {
    const { call, env } = await setup();
    assert.deepEqual((await call('/admin/venue-coaches/students')).data, [
      { venue_coach_id: 1, coach_name: 'ELSA', names: '王甲', party_size: 1, remaining: 12 },
      { venue_coach_id: 1, coach_name: 'ELSA', names: '王甲、陳乙', party_size: 2, remaining: 9 },
      { venue_coach_id: 2, coach_name: 'RITA', names: '林丙', party_size: 1, remaining: 2 },
    ]);
    assert.notEqual((await app.fetch(new Request('http://ultra.test/admin/venue-coaches/students', { redirect: 'manual' }), env)).status, 200);
  } finally { setClock(null); }
});

test('匯款：末五碼和備註存得進去、今日收款看得到；體驗課也能填末五碼', async () => {
  setClock(() => Date.parse('2027-01-01T04:00:00Z'));
  try {
    const { call, sql } = await setup();
    assert.equal((await call('/admin/revenue', { entry_date: '2027-01-01', item_category: 'custom', item_name: '測試', payment_method: '匯款', amount: 100, remittance_last5: '12345', content: '媽媽<代匯>' })).status, 200);
    const page = (await call('/admin/')).text;
    assert.match(page, /末五碼 12345/);
    assert.match(page, /媽媽&lt;代匯&gt;/);
    const trial = { coach_id: 1, area: 'strength', slot_date: '2027-01-02', slot_start_time: '10:00:00', customer_name: '體驗者', payment_method: '匯款', fee: 500 };
    assert.equal((await call('/admin/trial-bookings', { ...trial, remittance_last5: '12' })).status, 400);
    assert.equal((await call('/admin/trial-bookings', { ...trial, remittance_last5: '67890' })).status, 200);
    assert.equal(sql.prepare("SELECT remittance_last5 v FROM revenue_details WHERE customer_name = '體驗者'").get().v, '67890');
  } finally { setClock(null); }
});
