// LINE 自助登記：訪客登記姓名＋手機、看到自己的體驗課，櫃檯核對後連到會員。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW';
const NOON = Date.parse('2026-10-27T04:00:00Z');

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('desk', '${HASH}', 'front_desk')`);
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'line-nick')`);
  sql.exec(`INSERT INTO members (member_no, name, role) VALUES ('UF0001', '王小明', 'student'), ('UF0002', '李大華', 'student')`);
  sql.exec(`INSERT INTO trial_bookings (coach_id, area, slot_date, slot_start_time, customer_name, customer_phone) VALUES
    (1, 'strength', '2026-10-28', '10:00:00', '王小明', '0912-345-678'),
    (1, 'strength', '2026-10-29', '10:00:00', '別人', '0922333444'),
    (1, 'strength', '2026-10-20', '10:00:00', '王小明', '0912345678')`);
  let cookie = '';
  const call = async (method, path, { json, headers = {} } = {}) => {
    const h = { ...headers, ...(cookie ? { cookie } : {}) };
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: h, body, redirect: 'manual' }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, data };
  };
  const login = async () => {
    const res = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=desk&password=legacy-pass-1', redirect: 'manual' }), env);
    cookie = res.headers.get('set-cookie').split(';')[0];
  };
  const liff = (line, path, opt = {}) => call(opt.method ?? 'GET', path, { ...opt, headers: { 'X-Dev-Line-User-Id': line } });
  return { sql, call, login, liff };
}

test('訪客登記：格式檢查、手機正規化比對體驗課、不同人看不到', async () => {
  const { liff, sql } = setup();
  setClock(() => NOON);
  try {
    assert.equal((await liff('g1', '/api/liff/bookings/mine')).status, 403); // 沒登記也沒綁定
    assert.deepEqual((await liff('g1', '/api/liff/me')).data, { bound: false, profile: null });
    const reg = (line, name, phone) => liff(line, '/api/liff/profile/register', { method: 'POST', json: { name, phone } });
    assert.equal((await reg('g1', '王小明', '123')).status, 400);
    assert.equal((await reg('g1', ' ', '0912345678')).status, 400);
    assert.equal((await reg('line-nick', '王小明', '0912345678')).status, 400); // 已綁定的不用登記

    assert.equal((await reg('g1', '王 小明', '+886 912 345 678')).status, 200);
    assert.equal(sql.prepare('SELECT phone FROM line_profiles').get().phone, '0912345678');
    const mine = await liff('g1', '/api/liff/bookings/mine');
    assert.equal(mine.status, 200);
    assert.equal(mine.data.length, 1); // 過期的、別人的都不算
    assert.equal(mine.data[0].kind, 'trial');
    assert.equal(mine.data[0].slot_date, '2026-10-28');
    assert.equal(mine.data[0].coach_name, 'NICK');

    // 只知道電話、名字不同：看不到
    assert.equal((await reg('g2', '路人', '0912345678')).status, 200);
    assert.deepEqual((await liff('g2', '/api/liff/bookings/mine')).data, []);
    // 訪客不能用會員功能
    assert.equal((await liff('g1', '/api/liff/contracts/mine')).status, 403);
    // 重送＝更新
    assert.equal((await reg('g1', '王小明', '0912345678')).status, 200);
    assert.equal(sql.prepare('SELECT count(*) n FROM line_profiles').get().n, 2);
  } finally { setClock(null); }
});

test('櫃檯核對：連結後綁定到會員、之後不能自己改登記、重複連結被擋', async () => {
  const { liff, call, login, sql } = setup();
  setClock(() => NOON);
  try {
    await liff('g1', '/api/liff/profile/register', { method: 'POST', json: { name: '王小明', phone: '0912345678' } });
    await liff('g2', '/api/liff/profile/register', { method: 'POST', json: { name: '冒用', phone: '0912345678' } });
    assert.equal((await call('GET', '/admin/members/page')).status, 303); // 未登入
    await login();
    const page = await call('GET', '/admin/members/page');
    assert.match(page.text, /待核對的 LINE 登記/);
    assert.match(page.text, /王小明/);

    const link = (pid, mid) => call('POST', `/admin/line-profiles/${pid}/link`, { json: { member_id: mid } });
    const nick = await link(1, 1); // 教練不能被連結
    assert.equal(nick.status, 400);
    assert.equal((await link(1, 2)).status, 200);
    assert.equal(sql.prepare("SELECT line_user_id l FROM members WHERE id = 2").get().l, 'g1');
    const me = (await liff('g1', '/api/liff/me')).data;
    assert.equal(me.bound, true);
    assert.equal(me.name, '王小明');
    assert.equal((await liff('g1', '/api/liff/contracts/mine')).status, 200);
    // 連結後仍看得到體驗課
    assert.equal((await liff('g1', '/api/liff/bookings/mine')).data.filter((b) => b.kind === 'trial').length, 1);

    assert.equal((await link(1, 2)).status, 400); // 已連結過
    assert.equal((await link(2, 2)).status, 400); // 會員已綁定別的 LINE
    assert.equal((await liff('g1', '/api/liff/profile/register', { method: 'POST', json: { name: 'x', phone: '0912345678' } })).status, 400);
    // 略過：待核對的才能刪
    assert.equal((await call('POST', '/admin/line-profiles/2/dismiss')).status, 200);
    assert.equal((await call('POST', '/admin/line-profiles/1/dismiss')).status, 404);
    assert.equal((await call('POST', '/admin/line-profiles/2/dismiss')).status, 404);
  } finally { setClock(null); }
});
