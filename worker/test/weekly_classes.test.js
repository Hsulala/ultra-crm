// 平常的課：匯入（不重複、不動教練自己設定過的班型）、排班頁顯示與增減、權限。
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
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${HASH}', 'super_admin'), ('boss', '${HASH}', 'manager'), ('desk', '${HASH}', 'front_desk')`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach'), ('C2', 'YOKO', 'coach')");
  sql.exec("INSERT INTO coach_shift_patterns (coach_id, weekday, shift) VALUES (2, 0, 'evening')");
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const login = async (username) => {
    const r = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', body: new URLSearchParams({ username, password: 'legacy-pass-1' }), redirect: 'manual' }), env);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (path, json) => {
      const res = await app.fetch(new Request(`http://ultra.test${path}`, json === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(json) }), env);
      const body = await res.text();
      return { status: res.status, text: body, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(body) : null };
    };
  };
  const rows = (q) => sql.prepare(q).all();
  return { login, rows };
}
const DATA = {
  classes: [
    { coach_name: 'nick', weekday: 1, start_time: '10:00', students: '甲<b>', course_type: 'strength', note: '近 9 週上了 8 週' },
    { coach_name: '外部教練', weekday: 3, start_time: '19:40', students: '乙/丙' },
  ],
  patterns: { NICK: [[1, 'morning']], YOKO: [[2, 'morning']], 沒這人: [[0, 'morning']] },
};

test('匯入：先試跑不寫入；寫入後再匯入不重複；有班型的教練不動', async () => {
  const { login, rows } = setup();
  const call = await login('owner');
  const dry = await call('/admin/weekly-classes/import', DATA);
  assert.deepEqual(dry.data, { classes: 2, already: 0, shifts: 1, kept: ['YOKO'], unknown: ['沒這人'], committed: false });
  assert.equal(rows('SELECT * FROM weekly_classes').length, 0);
  assert.equal((await call('/admin/weekly-classes/import', { ...DATA, commit: true })).data.committed, true);
  const again = await call('/admin/weekly-classes/import', { ...DATA, commit: true });
  assert.deepEqual([again.data.classes, again.data.already, again.data.shifts], [0, 2, 0]);
  assert.deepEqual(rows('SELECT coach_id, coach_name, weekday, start_time FROM weekly_classes ORDER BY id').map((r) => ({ ...r })), [
    { coach_id: 1, coach_name: 'NICK', weekday: 1, start_time: '10:00' }, { coach_id: null, coach_name: '外部教練', weekday: 3, start_time: '19:40' }]);
  assert.deepEqual(rows('SELECT coach_id, weekday, shift FROM coach_shift_patterns ORDER BY coach_id').map((r) => ({ ...r })), [{ coach_id: 1, weekday: 1, shift: 'morning' }, { coach_id: 2, weekday: 0, shift: 'evening' }]);
  const bad = await call('/admin/weekly-classes/import', { classes: [{ ...DATA.classes[0], start_time: '25:00' }], commit: true });
  assert.equal(bad.status, 400);
});

test('排班頁：看得到平常的課、姓名有跳脫；店長能增減，櫃檯只能看', async () => {
  const { login, rows } = setup();
  await (await login('owner'))('/admin/weekly-classes/import', { ...DATA, commit: true });
  const boss = await login('boss');
  const page = await boss('/admin/schedule/page');
  assert.match(page.text, /甲&lt;b&gt;/);
  assert.match(page.text, /id="weekly-add"/);
  const add = { coach_id: 2, weekday: 0, start_time: '18:00', students: '丁', course_type: 'pilates' };
  assert.equal((await boss('/admin/weekly-classes', add)).status, 200);
  assert.equal((await boss('/admin/weekly-classes', add)).status, 400, '同一堂不重複');
  assert.equal((await boss('/admin/weekly-classes/1/remove', {})).status, 200);
  assert.equal(rows('SELECT * FROM weekly_classes').length, 2);
  assert.equal((await boss('/admin/weekly-classes/import', DATA)).status, 403);
  const desk = await login('desk');
  const view = await desk('/admin/schedule/page');
  assert.match(view.text, /外部教練/);
  assert.doesNotMatch(view.text, /id="weekly-add"|class="week-x"/);
  assert.equal((await desk('/admin/weekly-classes', add)).status, 403);
});
