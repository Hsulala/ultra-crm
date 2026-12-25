// 後台登入：輸錯太多次會停 15 分鐘（次數存在資料庫），改密碼後其他裝置要重新登入。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { wrap } from '../src/lib/db.js';
import { countFail, lockedMinutes, loginKeys } from '../src/lib/loginguard.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${HASH}', 'super_admin'), ('desk', '${HASH}', 'front_desk')`);
  const device = (ip = '203.0.113.9') => {
    let cookie = '';
    const call = async (method, path, { json, form } = {}) => {
      const h = { 'cf-connecting-ip': ip, ...(cookie ? { cookie } : {}) };
      let body;
      if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
      if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
      const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: h, body, redirect: 'manual' }), env);
      const set = res.headers.get('set-cookie');
      if (set) cookie = /Max-Age=0/i.test(set) ? '' : set.split(';')[0];
      const text = await res.text();
      let data = null; try { data = JSON.parse(text); } catch { /* 不是 JSON */ }
      return { status: res.status, location: res.headers.get('location'), text, data };
    };
    call.login = (username, password = 'legacy-pass-1') => call('POST', '/admin/login', { form: { username, password } });
    return call;
  };
  return { sql, device, db: wrap(binding) };
}

test('同一個來源對同一個帳號錯 8 次就停 15 分鐘，密碼對了也不行；別的帳號、別的來源不受影響', async () => {
  const { sql, device } = setup();
  const pc = device();
  for (let i = 0; i < 8; i += 1) assert.equal((await pc.login('desk', `wrong-${i}`)).status, 401);
  const locked = await pc.login('desk');
  assert.equal(locked.status, 429);
  assert.match(locked.text, /輸錯太多次，請 15 分鐘後再試/);
  assert.equal((await pc.login('DESK ')).status, 429); // 大小寫、空白不能繞過
  assert.equal((await pc.login('owner')).status, 303);
  assert.equal((await device('198.51.100.7').login('desk')).status, 303);
  // 時間到了就恢復
  sql.exec('UPDATE login_fails SET since = since - 900000');
  assert.equal((await pc.login('desk')).status, 303);
  assert.equal(sql.prepare("SELECT count(*) n FROM login_fails WHERE key LIKE '%|desk'").get().n, 0); // 成功後歸零
});

test('輪流試很多帳號也會被擋；IPv6 同一條線路算同一個來源', async () => {
  const { db } = setup();
  const t = 1_800_000_000_000;
  for (let i = 0; i < 40; i += 1) await countFail(db, loginKeys(`2001:db8:1:2::${i.toString(16)}`, `user${i}`), t);
  assert.equal(await lockedMinutes(db, loginKeys('2001:db8:1:2:ffff::1', 'someone'), t), 15);
  assert.equal(await lockedMinutes(db, loginKeys('2001:db8:1:3::1', 'someone'), t), 0);
  assert.equal(await lockedMinutes(db, loginKeys('2001:db8:1:2::9', 'someone'), t + 15 * 60_000), 0);
});

test('店長重設密碼：次數歸零，對方已登入的裝置要重新登入', async () => {
  const { sql, device } = setup();
  const owner = device(); const phone = device('198.51.100.7'); const pc = device();
  await owner.login('owner');
  assert.equal((await phone.login('desk')).status, 303);
  assert.equal((await phone('GET', '/admin/')).status, 200);
  for (let i = 0; i < 8; i += 1) await pc.login('desk', 'wrong');
  assert.equal((await pc.login('desk')).status, 429);

  const id = sql.prepare("SELECT id FROM admin_users WHERE username = 'desk'").get().id;
  assert.equal((await owner('POST', `/admin/accounts/${id}/password`, { json: { password: 'brand-new-1' } })).status, 200);
  const out = await phone('GET', '/admin/');
  assert.equal(out.status, 303);
  assert.equal(out.location, '/admin/login?changed=1');
  assert.match((await phone('GET', '/admin/login?changed=1')).text, /密碼已經更改過，請用新密碼重新登入/);
  assert.equal((await phone.login('desk')).status, 401);
  assert.equal((await pc.login('desk', 'brand-new-1')).status, 303); // 不用等 15 分鐘
  assert.equal((await phone.login('desk', 'brand-new-1')).status, 303);
  assert.equal((await phone('GET', '/admin/')).status, 200);
  assert.equal((await owner('GET', '/admin/')).status, 200); // 店長自己不受影響
});

test('自己改密碼：這台繼續用，其他裝置登出；目前的密碼一直猜也會被擋', async () => {
  const { device } = setup();
  const here = device(); const other = device('198.51.100.7');
  await here.login('desk'); await other.login('desk');
  const change = (current_password, new_password) => here('POST', '/admin/me/password', { json: { current_password, new_password } });
  assert.equal((await change('legacy-pass-1', 'my-new-pass')).status, 200);
  assert.equal((await here('GET', '/admin/')).status, 200);
  assert.equal((await other('GET', '/admin/')).status, 303);
  for (let i = 0; i < 8; i += 1) assert.equal((await change('guess', 'x-y-z-1')).status, 400);
  assert.equal((await change('my-new-pass', 'x-y-z-1')).status, 429);
});

test('以前就登入、沒改過密碼的裝置照常使用；次數的資料表壞掉時還是能登入', async () => {
  const { sql, device } = setup();
  const pc = device();
  await pc.login('desk');
  assert.equal(sql.prepare("SELECT password_changed_at p FROM admin_users WHERE username = 'desk'").get().p, null);
  assert.equal((await pc('GET', '/admin/')).status, 200);
  sql.exec('DROP TABLE login_fails');
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal((await device().login('desk', 'wrong')).status, 401);
    assert.equal((await device().login('desk')).status, 303);
  } finally { console.error = quiet; }
});
