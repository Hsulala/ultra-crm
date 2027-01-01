// 館方班表上實際約的課：匯入（試跑、不重複、不蓋掉系統的預約）、總覽課表顯示、權限。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const DATA = {
  classes: [
    ['2027-01-01', 19, '19:00', 'NICK', 'NICK', 'strength', '甲<b>'], ['2027-01-01', 10, '10:30', 'NICK', 'NICK', 'pilates', '乙'],
    ['2027-01-01', 9, '09:00', '場租2', 'ELSA', 'strength', '丙'], ['2026-03-05', 8, '08:30', 'NICK', 'NICK', 'strength', 'W1'],
  ],
  bookings: [['2027-01-08', 19, 'NICK', 1, 'strength'], ['2027-01-15', 19, 'NICK', 1, 'strength'], ['2027-01-15', 20, '沒這人', 1, 'strength']],
  venue: [['2027-01-02', 9, 1, 'ELSA', '丁', 1]],
};
async function setup() {
  const binding = createSqliteBinding();
  const sql = binding.sqlite;
  sql.exec(migrationsSql());
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('owner', '${HASH}', 'super_admin', NULL), ('nick', '${HASH}', 'coach', NULL)`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach'), ('S1', '甲', 'student')");
  sql.exec("INSERT INTO venue_rental_coaches (name) VALUES ('ELSA')");
  sql.exec("INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions) VALUES ('00001', 1, 'strength', '2026-12-01', 1000, 10)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 2)');
  // 系統裡已經有的預約
  sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2027-01-15', '19:00:00', 'strength')");
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const login = async (username) => {
    const r = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', body: new URLSearchParams({ username, password: 'legacy-pass-1' }), redirect: 'manual' }), env);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (path, json) => {
      const res = await app.fetch(new Request(`http://ultra.test${path}`, json === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(json) }), env);
      const text = await res.text();
      return { status: res.status, text, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
    };
  };
  const rows = (q) => sql.prepare(q).all().map((r) => ({ ...r }));
  return { login, rows, sql };
}

test('班表的課：試跑不寫入，寫入後再匯入不重複，系統原有預約不動、堂數不變', async () => {
  setClock(() => Date.parse('2027-01-01T04:00:00Z'));
  try {
    const { login, rows } = await setup();
    const call = await login('owner');
    const dry = (await call('/admin/schedule-classes/import', DATA)).data;
    assert.deepEqual(dry, { classes: 4, bookings: 1, venue: 1, skipped: 2, committed: false });
    assert.equal(rows('SELECT id FROM schedule_classes').length, 0);
    assert.equal((await call('/admin/schedule-classes/import', { ...DATA, commit: true })).data.committed, true);
    assert.deepEqual(rows('SELECT slot_date, slot_start_time, import_batch IS NOT NULL AS imported FROM bookings ORDER BY slot_date'), [
      { slot_date: '2027-01-08', slot_start_time: '19:00:00', imported: 1 }, { slot_date: '2027-01-15', slot_start_time: '19:00:00', imported: 0 }]);
    assert.deepEqual(rows('SELECT slot_number, customer_name, slot_start_time FROM venue_bookings'), [{ slot_number: 1, customer_name: '丁', slot_start_time: '09:00:00' }]);
    assert.deepEqual(rows('SELECT used_sessions FROM contracts'), [{ used_sessions: 0 }]);
    const again = (await call('/admin/schedule-classes/import', { ...DATA, commit: true })).data;
    assert.deepEqual([again.classes, again.bookings, again.venue], [0, 0, 0]);

    // 總覽課表：店內、場租、皮拉提斯三種位置都看得到，姓名有跳脫；今日預約數算進來
    const page = (await call('/admin/')).text;
    assert.match(page, /grid-sheet[^>]*>\s*甲&lt;b&gt;/);
    assert.match(page, /丙／ELSA/);
    assert.match(page, /10:30 乙／NICK/);
    assert.match(page, /<div class="value">3<\/div>/);
    assert.match((await call('/admin/?d=2026-03-05')).text, /08:30 W1/);
    assert.match((await call('/admin/day/print?d=2027-01-01')).text, /甲&lt;b&gt;/);
    // 同一位教練同一時段在系統裡有預約時，只顯示系統的
    assert.equal((await call('/admin/schedule-classes/import', { classes: [['2027-01-15', 19, '19:00', 'NICK', 'NICK', 'strength', '重複的課']], commit: true })).data.classes, 1);
    assert.doesNotMatch((await call('/admin/?d=2027-01-15')).text, /重複的課/);
    assert.equal((await call('/admin/schedule-classes/1/remove', {})).status, 200);
    assert.equal((await call('/admin/schedule-classes/1/remove', {})).status, 404);
  } finally { setClock(null); }
});

test('班表的課：只有超級管理者能匯入；過去的日期不能當預約；格式不對整批不寫', async () => {
  setClock(() => Date.parse('2027-01-01T04:00:00Z'));
  try {
    const { login, rows } = await setup();
    const coach = await login('nick');
    assert.equal((await coach('/admin/schedule-classes/import', DATA)).status, 403);
    assert.equal((await coach('/admin/schedule-classes/1/remove', {})).status, 403);
    const call = await login('owner');
    assert.equal((await call('/admin/schedule-classes/import', { bookings: [['2026-12-31', 19, 'NICK', 1, 'strength']], commit: true })).status, 400);
    assert.equal((await call('/admin/schedule-classes/import', { classes: [...DATA.classes, ['2027-01-01', 9, '9點', 'NICK', 'NICK', 'strength', '甲']], commit: true })).status, 400);
    assert.equal(rows('SELECT id FROM schedule_classes').length, 0);
  } finally { setClock(null); }
});
