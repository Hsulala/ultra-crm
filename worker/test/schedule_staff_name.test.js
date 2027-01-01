// 沒有後台帳號的人員也能排班：只寫名字。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1

test('排班只寫名字：排班頁和當日列印看得到、姓名有跳脫；三種身分只能填一種；可以移除', async () => {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  binding.sqlite.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('boss', '${HASH}', 'manager')`);
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const r = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', body: new URLSearchParams({ username: 'boss', password: 'legacy-pass-1' }), redirect: 'manual' }), env);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const get = async (path) => (await app.fetch(new Request(`http://ultra.test${path}`, { headers: { cookie } }), env)).text();
  const post = (path, json) => app.fetch(new Request(`http://ultra.test${path}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(json) }), env);
  const day = { work_date: '2027-01-05', shift: 'evening' };
  const ok = await post('/admin/schedule', { ...day, staff_name: ' 小<b>美 ' });
  assert.equal(ok.status, 200);
  const row = await ok.json();
  assert.equal(row.staff_name, '小<b>美');
  assert.equal((await post('/admin/schedule', { ...day, staff_name: '  ' })).status, 400);
  assert.equal((await post('/admin/schedule', { ...day, staff_name: '小美', admin_user_id: 1 })).status, 400);
  assert.equal((await post('/admin/schedule', { ...day, admin_user_id: 1 })).status, 200);
  for (const path of ['/admin/schedule/page?year=2027&month=1', '/admin/day/print?d=2027-01-05']) {
    const page = await get(path);
    assert.match(page, /小&lt;b&gt;美/);
    assert.match(page, /boss/);
  }
  assert.equal((await post(`/admin/schedule/${row.id}/remove`, {})).status, 200);
  assert.doesNotMatch(await get('/admin/day/print?d=2027-01-05'), /小&lt;b&gt;美/);
});

test('0018 重建排班表：原有的班一筆不少、編號和狀態不變', () => {
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const at = files.findIndex((f) => f.startsWith('0018'));
  const db = new DatabaseSync(':memory:');
  for (const f of files.slice(0, at)) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  db.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach')");
  db.exec("INSERT INTO schedules (id, work_date, shift, coach_id, status) VALUES (7, '2027-01-01', 'morning', 1, 'published'), (9, '2027-01-02', 'evening', 1, 'draft')");
  const all = () => db.prepare('SELECT id, work_date, shift, coach_id, admin_user_id, status, created_at, updated_at FROM schedules ORDER BY id').all();
  const before = all();
  db.exec(readFileSync(new URL(files[at], dir), 'utf8'));
  assert.deepEqual(all(), before);
  assert.equal(Number(db.prepare("INSERT INTO schedules (work_date, shift, staff_name) VALUES ('2027-01-03', 'evening', '小美')").run().lastInsertRowid), 10);
});
