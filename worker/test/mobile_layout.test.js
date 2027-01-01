// 手機版改版（底部分頁列、總覽「今天」卡片、會員名單一列一位、會員詳細頁頭像與數字卡）的自動測試。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';
import { upcomingClasses } from '../src/services/bookings.js';

const LEGACY_HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const NOON = Date.parse('2026-12-10T04:00:00Z'); // 台北 2026-12-10（四）12:00

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec("INSERT INTO members (id, member_no, name, role) VALUES (1, 'C1', 'NICK', 'coach')");
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES
    ('owner', '${LEGACY_HASH}', 'manager', NULL), ('desk', '${LEGACY_HASH}', 'front_desk', NULL), ('nick', '${LEGACY_HASH}', 'coach', 1)`);
  sql.exec(`INSERT INTO members (id, member_no, name, role, line_user_id, phone, membership_start_date, membership_active_until) VALUES
    (2, 'UF0001', '甲會員', 'student', 'line-1', '0912-345-678', '2026-09-01', '2026-12-31'),
    (3, 'UF0002', '乙學員', 'student', NULL, NULL, NULL, NULL),
    (4, 'UF0003', '丙會員', 'student', NULL, '0922000111', '2026-11-20', '2026-12-20'),
    (5, 'UF0004', '丁過期', 'student', NULL, NULL, '2026-11-01', '2026-12-01')`);
  sql.exec("INSERT INTO contracts (id, contract_no, coach_id, purchase_date, unit_price, total_sessions, used_sessions) VALUES (1, 'A1', 1, '2026-09-01', 1000, 10, 9), (2, 'A2', 1, '2026-11-01', 1200, 10, 2)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (2, 2)');
  let cookie = '';
  const call = async (method, path, { json, form } = {}) => {
    const h = cookie ? { cookie } : {};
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
  return { sql, call, login };
}

const navLinks = (html) => [...html.slice(html.indexOf('<nav id="side-nav">'), html.indexOf('</nav>')).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

test('今天卡片的資料：已上完／未到的不算，正在上的那一小時算「上課中」，同時段放一起，之後最多列 3 個時段', () => {
  const hours = ['09:00:00', '10:00:00', '14:00:00', '15:00:00', '16:00:00', '17:00:00', '18:00:00'];
  const empty = () => Object.fromEntries(hours.map((h) => [h, []]));
  const coach = { coach_name: 'NICK', cells: { ...empty(), '09:00:00': [{ students: '甲', status: 'completed' }], '10:00:00': [{ students: '乙', status: 'booked' }], '15:00:00': [{ students: '【體驗】丙', kind: 'trial' }], '16:00:00': [{ students: '己', status: 'no_show' }] } };
  const venue = { cells: { ...empty(), '10:00:00': [{ students: '客人(1對2)', coach: '阿明（場租）' }], '17:00:00': [{ students: '庚', coach: '阿明（場租）' }], '18:00:00': [{ students: '辛', coach: '阿明（場租）' }] } };
  const pilates = { ...empty(), '14:00:00': [{ students: '丁、戊', coach: 'YOKO', status: 'booked' }] };
  const grid = { hours, columns: [coach], venue_columns: [venue], pilates_cells: pilates };

  const at10 = upcomingClasses(grid, 10);
  assert.equal(at10.booked, 8);
  assert.equal(at10.left, 6);
  assert.equal(at10.next.time, '10:00');
  assert.equal(at10.next.now, true);
  assert.deepEqual(at10.next.classes.map((x) => [x.who, x.coach, x.area]), [['乙', 'NICK', '重訓'], ['客人(1對2)', '阿明（場租）', null]]);
  assert.deepEqual(at10.later.map((s) => s.time), ['14:00', '15:00', '17:00']);
  assert.equal(at10.later[0].classes[0].area, '皮拉提斯');

  const at8 = upcomingClasses(grid, 8);
  assert.equal(at8.next.time, '10:00');
  assert.equal(at8.next.now, false);

  const night = upcomingClasses(grid, 19);
  assert.equal(night.left, 0);
  assert.equal(night.next, null);
  assert.equal(night.booked, 8);
});

test('總覽：看今天時有「今天」卡片（日期、進館人數、接下來的課），看別天就沒有', async () => {
  const { call, login, sql } = setup();
  setClock(() => NOON);
  try {
    sql.exec(`INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area, status) VALUES
      (1, 2, '2026-12-10', '09:00:00', 'strength', 'completed'),
      (1, 2, '2026-12-10', '14:00:00', 'strength', 'booked'),
      (1, 1, '2026-12-10', '16:00:00', 'strength', 'booked')`);
    await login('desk');
    await call('POST', '/admin/checkin/manual', { json: { member_id: 2 } });
    await call('POST', '/admin/checkin/manual', { json: { member_id: 4 } });
    const home = (await call('GET', '/admin/')).text;
    const card = home.slice(home.indexOf('class="today-card"'), home.indexOf('</section>'));
    assert.match(card, /12\/10（四）/);
    assert.match(card, /<b>2<\/b>人進館/);
    assert.match(card, /<b>2<\/b>堂還沒上/);
    assert.match(card, /接下來的課[\s\S]*14:00[\s\S]*甲會員[\s\S]*NICK・重訓/);
    assert.match(card, /16:00[\s\S]*乙學員/);
    assert.doesNotMatch(card, /09:00/);
    assert.doesNotMatch((await call('GET', '/admin/?d=2026-12-11')).text, /class="today-card"/);
  } finally { setClock(null); }
});

test('手機下方分頁列跟著側欄選單；側欄只列這個身分打得開的頁面', async () => {
  const { call, login } = setup();
  await login('nick');
  const coach = (await call('GET', '/admin/')).text;
  assert.match(coach, /<nav class="tabbar" id="tabbar"/);
  assert.deepEqual(navLinks(coach), ['/admin/', '/admin/sales/page', '/admin/contracts/page', '/admin/checkin/page', '/admin/members/page', '/admin/inbody/page', '/admin/cash/page', '/admin/schedule/page', '/admin/venue-coaches/page', '/admin/me/page']);
  for (const path of navLinks(coach)) assert.equal((await call('GET', path)).status, 200, path);

  await login('desk');
  const desk = navLinks((await call('GET', '/admin/')).text);
  assert.ok(desk.includes('/admin/members/page') && desk.includes('/admin/schedule/page') && desk.includes('/admin/cash/page'));
  assert.ok(!desk.includes('/admin/revenue/page'), '櫃檯打不開營收報表，不放入口');
  for (const path of desk) assert.equal((await call('GET', path)).status, 200, path);

  await login('owner');
  assert.ok(navLinks((await call('GET', '/admin/')).text).includes('/admin/revenue/page'));
});

test('會員名單：手機一列一位，可以直接撥電話、看到會籍剩幾天；身分篩選是一排按鈕', async () => {
  const { call, login } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    const page = (await call('GET', '/admin/members/page')).text;
    const rows = page.slice(page.indexOf('class="mlist"'), page.indexOf('class="m-desktop"'));
    assert.match(rows, /甲會員[\s\S]*會籍到 2026-12-31[\s\S]*href="tel:0912-345-678"/);
    assert.match(rows, /丙會員[\s\S]*會籍剩 10 天/);
    assert.match(rows, /丁過期[\s\S]*會籍過期 9 天/);
    assert.match(page, /class="chip on"[^>]*>全部</);
    assert.match(page, /href="\/admin\/members\/page\?kind=on_leave#member-list"/);
    const searched = (await call('GET', '/admin/members/page?q=%E4%B8%99&kind=student')).text;
    assert.match(searched, /href="\/admin\/members\/page\?q=%E4%B8%99&kind=coach#member-list"/);
    assert.match(searched, /<input type="hidden" id="f-kind" value="student">/);
  } finally { setClock(null); }
});

test('會員詳細頁：上方數字卡（會籍、剩餘堂數、上次來、下一堂課），日期不會被切成「1,2,-,0,9」', async () => {
  const { call, login, sql } = setup();
  setClock(() => NOON);
  try {
    sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area, status) VALUES (1, 2, '2026-12-14', '19:00:00', 'strength', 'booked')");
    sql.exec("INSERT INTO checkins (member_id, checked_in_at, visit_date, method) VALUES (2, '2026-12-08T02:00:00Z', '2026-12-08', 'manual')");
    await login('desk');
    assert.match((await call('GET', '/admin/members/2/page')).text, /上次來[\s\S]*2026\/12\/08[\s\S]*這個月來了 1 天/);
    await call('POST', '/admin/checkin/manual', { json: { member_id: 2 } });
    const t = (await call('GET', '/admin/members/2/page')).text;
    const hero = t.slice(t.indexOf('class="md-hero"'), t.indexOf('</section>'));
    assert.match(hero, /href="tel:0912-345-678"/);
    assert.match(hero, /會籍到期[\s\S]*2026\/12\/31[\s\S]*還有 21 天/);
    assert.match(hero, /教練課剩餘[\s\S]*<b>8<small> 堂<\/small><\/b>[\s\S]*1 份合約進行中/);
    assert.match(hero, /上次來[\s\S]*<b>今天<\/b>[\s\S]*這個月來了 2 天/);
    assert.match(hero, /下一堂課[\s\S]*12\/14 19:00[\s\S]*NICK・重訓/);
    assert.match(t, /<span class="vs-day">12-10<\/span><span class="vs-day">12-08<\/span>/);
    assert.doesNotMatch(t, /\d,\d,-,\d/);
    // 會籍可以在這頁直接續約／改日期，也可以停用
    assert.match(t, /id="ms-edit"/);
    assert.match(t, /刪除／停用這位會員/);
    const saved = await call('POST', '/admin/members/2/membership', { json: { membership_start_date: '2027-01-01', membership_active_until: '2027-06-30' } });
    assert.equal(saved.status, 200);
    assert.match((await call('GET', '/admin/members/2/page')).text, /2027\/06\/30/);
  } finally { setClock(null); }
});
