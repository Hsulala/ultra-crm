// 後台用 LINE 登入、我的帳號（改密碼、綁定／解除 LINE）、帳號管理（重設密碼、解除 LINE、對應教練、改角色）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1

function setup({ devMode = true } = {}) {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), ...(devMode ? { DEV_MODE: 'true' } : {}) };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${HASH}', 'super_admin'), ('desk', '${HASH}', 'front_desk'), ('amy', '${HASH}', 'coach')`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'AMY', 'coach'), ('S1', '小明', 'student')");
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
    return { status: res.status, text, data, location: res.headers.get('location') };
  };
  const login = (username, password = 'legacy-pass-1') => call('POST', '/admin/login', { form: { username, password } });
  const lineLogin = (line, name = 'LINE 小美') => call('POST', '/admin/login/line', { json: { id_token: null }, headers: { 'X-Dev-Line-User-Id': line, 'X-Dev-Line-Name': encodeURIComponent(name) } });
  const account = (username) => sql.prepare('SELECT * FROM admin_users WHERE username = ?').get(username);
  return { sql, call, login, lineLogin, account, clearCookie: () => { cookie = ''; } };
}

test('登入頁有「用 LINE 登入」，連到後台專用的 LIFF 頁', async () => {
  const { call } = setup();
  const page = await call('GET', '/admin/login');
  assert.equal(page.status, 200);
  assert.match(page.text, /href="\/liff\/admin-login\/"/);
  assert.match(page.text, /用 LINE 登入/);
});

test('第一次用 LINE：還沒綁定 → 輸入一次帳密就綁上；之後直接用 LINE 登入', async () => {
  const { call, login, lineLogin, account } = setup();
  const first = await lineLogin('U-amy');
  assert.equal(first.status, 200);
  assert.equal(first.data.status, 'unbound');
  assert.equal(first.data.redirect, '/admin/login');
  // 還沒有登入後台
  assert.equal((await call('GET', '/admin/')).status, 303);
  const page = await call('GET', '/admin/login');
  assert.match(page.text, /已通過 LINE 驗證/);
  assert.match(page.text, /登入並綁定 LINE/);
  assert.doesNotMatch(page.text, /href="\/liff\/admin-login\/"/);

  // 帳密打錯：不綁定，提示還在
  const wrong = await login('amy', 'nope');
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /已通過 LINE 驗證/);
  assert.equal(account('amy').line_user_id, null);

  const ok = await login('amy');
  assert.equal(ok.status, 303);
  assert.equal(ok.location, '/admin/?msg=line_bound');
  assert.equal(account('amy').line_user_id, 'U-amy');
  assert.ok(account('amy').line_bound_at);
  assert.ok(account('amy').last_login_at);
  const dash = await call('GET', '/admin/?msg=line_bound');
  assert.match(dash.text, /class="flash"[^>]*>已綁定 LINE/);

  // 登出後直接用 LINE 登入
  await call('POST', '/admin/logout');
  assert.equal((await call('GET', '/admin/')).status, 303);
  const again = await lineLogin('U-amy');
  assert.deepEqual(again.data, { status: 'ok', redirect: '/admin/' });
  assert.equal((await call('GET', '/admin/')).status, 200);
});

test('同一個 LINE 不能綁兩個帳號；停用的帳號不能用 LINE 登入', async () => {
  const { sql, call, login, lineLogin, account } = setup();
  await lineLogin('U-amy');
  await login('amy');
  await call('POST', '/admin/logout');
  // 有人拿已經綁給 amy 的 LINE…其實會直接登入成 amy；另一個沒綁的 LINE 綁給 desk
  await lineLogin('U-desk');
  await login('desk');
  assert.equal(account('desk').line_user_id, 'U-desk');
  // 直接在資料層確認唯一性：desk 想改綁 amy 的 LINE 會被擋
  await call('POST', '/admin/logout');
  await login('desk');
  const steal = await call('POST', '/admin/me/line', { json: { id_token: null }, headers: { 'X-Dev-Line-User-Id': 'U-amy' } });
  assert.equal(steal.status, 400);
  assert.match(steal.data.detail, /已經綁定後台帳號「amy」/);
  assert.equal(account('desk').line_user_id, 'U-desk');

  sql.exec("UPDATE admin_users SET is_active = 0 WHERE username = 'amy'");
  await call('POST', '/admin/logout');
  const denied = await lineLogin('U-amy');
  assert.equal(denied.status, 403);
  assert.match(denied.data.detail, /停用/);
  assert.equal((await call('GET', '/admin/')).status, 303);
});

test('等待綁定的 LINE 十分鐘後失效；可以按「不要綁定」取消', async () => {
  const { call, login, lineLogin, account } = setup();
  const t0 = Date.parse('2026-12-12T02:00:00Z');
  setClock(() => t0);
  try {
    await lineLogin('U-x');
    assert.match((await call('GET', '/admin/login')).text, /已通過 LINE 驗證/);
    setClock(() => t0 + 11 * 60_000);
    assert.doesNotMatch((await call('GET', '/admin/login')).text, /已通過 LINE 驗證/);
    const ok = await login('desk');
    assert.equal(ok.location, '/admin');
    assert.equal(account('desk').line_user_id, null);
  } finally {
    setClock(null);
  }
  await call('POST', '/admin/logout');
  await lineLogin('U-y');
  const cancel = await call('POST', '/admin/login/line/cancel');
  assert.equal(cancel.status, 303);
  assert.doesNotMatch((await call('GET', '/admin/login')).text, /已通過 LINE 驗證/);
  await login('desk');
  assert.equal(account('desk').line_user_id, null);
});

test('正式環境（沒有 DEV_MODE）不能用測試標頭冒充 LINE 身分', async () => {
  const { lineLogin } = setup({ devMode: false });
  const res = await lineLogin('U-amy');
  assert.equal(res.status, 401);
  assert.match(res.data.detail, /缺少 Bearer Token/);
});

test('我的帳號：改密碼要先輸入目前密碼；自己綁定、解除 LINE', async () => {
  const { call, login, account } = setup();
  assert.equal((await call('GET', '/admin/me/page')).status, 303);
  await login('desk');
  const page = await call('GET', '/admin/me/page');
  assert.equal(page.status, 200);
  assert.match(page.text, /尚未綁定/);
  assert.match(page.text, /href="\/liff\/admin-login\/\?mode=bind"/);

  assert.equal((await call('POST', '/admin/me/password', { json: { current_password: 'nope', new_password: 'new-pass-1' } })).status, 400);
  assert.equal((await call('POST', '/admin/me/password', { json: { current_password: 'legacy-pass-1', new_password: '123' } })).status, 400);
  assert.equal((await call('POST', '/admin/me/password', { json: { current_password: 'legacy-pass-1', new_password: 'new-pass-1' } })).status, 200);
  await call('POST', '/admin/logout');
  assert.equal((await login('desk')).status, 401);
  assert.equal((await login('desk', 'new-pass-1')).status, 303);

  const bind = await call('POST', '/admin/me/line', { json: { id_token: null }, headers: { 'X-Dev-Line-User-Id': 'U-desk', 'X-Dev-Line-Name': 'Desk' } });
  assert.deepEqual(bind.data, { status: 'ok', redirect: '/admin/me/page?msg=line_bound' });
  assert.equal(account('desk').line_user_id, 'U-desk');
  assert.match((await call('GET', '/admin/me/page')).text, /已綁定/);
  assert.equal((await call('POST', '/admin/me/line/unbind')).status, 200);
  assert.equal(account('desk').line_user_id, null);
});

test('帳號管理：重設密碼、解除 LINE、教練帳號對應教練、改角色（只有超級管理者）', async () => {
  const { sql, call, login, account } = setup();
  const amyId = account('amy').id;
  const deskId = account('desk').id;
  sql.exec(`UPDATE admin_users SET line_user_id = 'U-amy', line_display_name = 'Amy' WHERE id = ${amyId}`);

  await login('desk');
  assert.equal((await call('POST', `/admin/accounts/${amyId}/password`, { json: { password: 'whatever-1' } })).status, 403);
  assert.equal((await call('GET', '/admin/accounts/page')).status, 403);
  await call('POST', '/admin/logout');

  await login('owner');
  const page = await call('GET', '/admin/accounts/page');
  assert.equal(page.status, 200);
  assert.match(page.text, /已綁定<\/span> Amy/);
  assert.match(page.text, /對應教練：/);

  assert.equal((await call('POST', `/admin/accounts/${amyId}/password`, { json: { password: '12' } })).status, 400);
  assert.equal((await call('POST', `/admin/accounts/${amyId}/password`, { json: { password: 'amy-new-1' } })).status, 200);
  assert.equal((await call('POST', `/admin/accounts/${amyId}/line/unbind`)).status, 200);
  assert.equal(account('amy').line_user_id, null);

  const student = sql.prepare("SELECT id FROM members WHERE member_no = 'S1'").get().id;
  const coach = sql.prepare("SELECT id FROM members WHERE member_no = 'C1'").get().id;
  assert.equal((await call('POST', `/admin/accounts/${amyId}/linked-member`, { json: { member_id: student } })).status, 400);
  assert.equal((await call('POST', `/admin/accounts/${amyId}/linked-member`, { json: { member_id: coach } })).status, 200);
  assert.equal(account('amy').linked_member_id, coach);
  assert.equal((await call('POST', `/admin/accounts/${amyId}/linked-member`, { json: { member_id: null } })).status, 200);
  assert.equal(account('amy').linked_member_id, null);

  assert.equal((await call('POST', `/admin/accounts/${deskId}/role`, { json: { role: 'manager' } })).status, 200);
  assert.equal(account('desk').role, 'manager');
  assert.equal((await call('POST', `/admin/accounts/${deskId}/role`, { json: { role: 'boss' } })).status, 400);
  assert.equal((await call('POST', `/admin/accounts/${account('owner').id}/role`, { json: { role: 'coach' } })).status, 400);

  // 新增帳號：密碼太短擋下；教練帳號可以直接對應教練
  assert.equal((await call('POST', '/admin/accounts', { json: { username: 'bob', password: '1', role: 'front_desk' } })).status, 400);
  const created = await call('POST', '/admin/accounts', { json: { username: ' kai ', password: 'kai-pass-1', role: 'coach', linked_member_id: coach } });
  assert.equal(created.status, 200);
  assert.equal(account('kai').linked_member_id, coach);
  await call('POST', '/admin/logout');
  assert.equal((await login('amy', 'amy-new-1')).status, 303);
});
