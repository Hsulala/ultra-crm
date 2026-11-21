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

test('批次連結：同名唯一或編號相符才連，同名多位／對不到／搶同一人的留給人工', async () => {
  const { liff, call, login, sql } = setup();
  sql.exec(`INSERT INTO members (member_no, name, role) VALUES ('UF0003', '陳同名', 'student'), ('UF0004', '陳同名', 'student'), ('UF0005', '林唯一', 'student')`);
  const reg = (line, name, hint) => liff(line, '/api/liff/profile/register', { method: 'POST', json: { name, phone: '0911222333', display_name: `暱稱-${name}`, picture_url: 'https://profile.line-scdn.net/x', member_hint: hint } });
  await reg('a', '林唯一'); // 唯一同名 → 連
  await reg('b', '陳同名'); // 兩位同名、沒編號 → 留
  await reg('c', '陳同名', 'uf0004'); // 同名但編號對得上 UF0004 → 連
  await reg('d', '不存在'); // 對不到 → 留
  await login();
  const page = await call('GET', '/admin/members/page');
  assert.match(page.text, /找不到同名學員/);
  assert.match(page.text, /編號相符/);
  const res = await call('POST', '/admin/line-profiles/link-suggested');
  assert.equal(res.status, 200);
  assert.equal(res.data.linked, 2);
  assert.equal(res.data.left, 2);
  const bound = (no) => sql.prepare('SELECT line_user_id l FROM members WHERE member_no = ?').get(no).l;
  assert.equal(bound('UF0005'), 'a');
  assert.equal(bound('UF0004'), 'c');
  assert.equal(bound('UF0003'), null);
  assert.equal(sql.prepare('SELECT linked_by_admin_id n FROM line_profiles WHERE line_user_id = ?').get('a').n, 1);
  // 非 https://profile.line-scdn.net 的圖片網址不存
  await liff('e', '/api/liff/profile/register', { method: 'POST', json: { name: '某人', phone: '0911222333', picture_url: 'https://evil.example/x.png' } });
  assert.equal(sql.prepare('SELECT picture_url p FROM line_profiles WHERE line_user_id = ?').get('e').p, null);
});

test('教練幫自己的學員綁定：只看得到自己的、可發綁定碼或確認登記，不能動別人的學員', async () => {
  const { liff, sql } = setup();
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C2', 'YOKO', 'coach', 'line-yoko')`);
  sql.exec(`INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions) VALUES ('A1', 1, 'strength', '2026-10-01', 1000, 3), ('A2', 4, 'strength', '2026-10-01', 1000, 3)`);
  // 王小明(id 2)是 NICK 的學員；張他人(id 5)是 YOKO(id 4) 的學員
  sql.exec(`INSERT INTO members (member_no, name, role) VALUES ('UF0009', '張他人', 'student')`); // id 5，YOKO 的學員
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 2), (2, 5)');
  await liff('g1', '/api/liff/profile/register', { method: 'POST', json: { name: '王小明', phone: '0912345678', display_name: '小明' } });

  const mine = await liff('line-nick', '/api/liff/coach/students');
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.data.map((s) => s.name), ['王小明']); // 看不到 YOKO 的學員
  assert.equal(mine.data[0].profiles.length, 1);
  assert.equal(mine.data[0].profiles[0].phone, '0912-***-678'); // 手機遮罩
  assert.equal((await liff('g1', '/api/liff/coach/students')).status, 403); // 訪客不是教練

  const stu = mine.data[0].id;
  const code = await liff('line-nick', `/api/liff/coach/students/${stu}/binding-code`, { method: 'POST' });
  assert.equal(code.status, 200);
  assert.match(code.data.code, /^\d{6}$/);
  assert.equal(sql.prepare('SELECT created_by_member_id n FROM binding_codes').get().n, 1);
  assert.equal((await liff('line-nick', '/api/liff/coach/students/5/binding-code', { method: 'POST' })).status, 403); // 別人的學員
  assert.equal((await liff('line-nick', '/api/liff/coach/students/5/link', { method: 'POST', json: { profile_id: 1 } })).status, 400); // 姓名不符且不是自己學員

  const link = await liff('line-nick', `/api/liff/coach/students/${stu}/link`, { method: 'POST', json: { profile_id: 1 } });
  assert.equal(link.status, 200);
  assert.equal(sql.prepare('SELECT line_user_id l FROM members WHERE id = 2').get().l, 'g1');
  assert.equal(sql.prepare('SELECT linked_by_coach_id n FROM line_profiles').get().n, 1);
  assert.deepEqual((await liff('line-nick', '/api/liff/coach/students')).data, []);
  // 綁定碼流程也能走通
  const code2 = await liff('line-yoko', '/api/liff/coach/students/5/binding-code', { method: 'POST' });
  const redeem = await liff('g9', '/api/liff/binding/redeem', { method: 'POST', json: { code: code2.data.code } });
  assert.equal(redeem.status, 200);
});
