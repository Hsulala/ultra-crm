// 實際使用時遇到的問題：合約頁「掛上收款」、教練堂數歸屬、手機版表單。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const NOON = Date.parse('2026-10-27T04:00:00Z'); // 台北 12:00

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('boss', '${HASH}', 'manager')`);
  // 教練 1 NICK、2 YOKO；學員 3、4 是 1對2 的兩位
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'line-nick'), ('C2', 'YOKO', 'coach', 'line-yoko'),
    ('UF0001', '甲<b>學員', 'student', NULL), ('UF0002', '乙學員', 'student', NULL)`);
  // 合約登記在 NICK 名下（1對2），但兩位教練輪流上
  sql.exec(`INSERT INTO contracts (contract_no, coach_id, course_type, purchase_date, unit_price, total_sessions) VALUES ('P12', 1, 'strength', '2026-10-01', 1000, 10)`);
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (1, 4)');
  sql.exec(`INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES
    (1, 1, '2026-10-27', '10:00:00', 'strength'), (2, 1, '2026-10-27', '18:00:00', 'strength'), (2, 1, '2026-10-27', '19:00:00', 'strength')`);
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
    return { status: res.status, text, data };
  };
  const login = (username) => call('POST', '/admin/login', { form: { username, password: 'legacy-pass-1' } });
  const liff = (line, path, opt = {}) => call(opt.method ?? 'GET', path, { ...opt, headers: { 'X-Dev-Line-User-Id': line } });
  return { sql, call, login, liff };
}

test('教練堂數算給實際簽到上課的教練，不是合約上登記的教練（1對2 輪流上課）', async () => {
  const { sql, call, login, liff } = setup();
  setClock(() => NOON);
  try {
    const ids = sql.prepare('SELECT id, coach_id FROM bookings ORDER BY id').all();
    for (const b of ids) {
      const line = b.coach_id === 1 ? 'line-nick' : 'line-yoko';
      assert.equal((await liff(line, `/api/liff/signin/${b.id}`, { method: 'POST', json: { status: 'completed' } })).status, 200);
    }
    // 舊表匯入的上課紀錄（沒有預約）照舊算合約上的教練
    sql.exec("INSERT INTO contract_sessions (contract_id, session_no, session_date) VALUES (1, 9, '2026-10-05')");
    await login('boss');
    const counts = (await call('GET', '/admin/revenue/coach-performance?year=2026&month=10')).data;
    const of = (id) => counts.find((x) => x.coach_id === id)?.strength_count ?? 0;
    assert.equal(of(1), 2); // NICK：自己上的 1 堂＋舊表 1 堂
    assert.equal(of(2), 2); // YOKO：輪到她上的 2 堂
  } finally {
    setClock(null);
  }
});

test('合約頁：掛上收款的視窗在頁面裡（不是被塞進網頁標題）、手機版表單標籤縮短', async () => {
  const { call, login } = setup();
  await login('boss');
  const page = await call('GET', '/admin/contracts/page');
  assert.equal(page.status, 200);
  const title = /<title>([\s\S]*?)<\/title>/.exec(page.text)[1];
  assert.equal(title, '合約管理 - Ultra Fitness 後台');
  const body = page.text.slice(page.text.indexOf('<body'));
  assert.match(body, /id="attach-modal"/);
  assert.match(body, /function openAttach\(/);
  assert.doesNotMatch(body, /prompt\("這筆是哪一種/);
  assert.doesNotMatch(page.text, /兩人共用同一份合約的堂數）/); // 長標籤拆成欄位下方的小字
  assert.match(page.text, /class="field-hint">兩人共用同一份合約的堂數/);
  // 學員姓名在選單裡會被跳脫，不會變成 HTML
  assert.match(page.text, /甲&lt;b&gt;學員/);
});

test('手機版：表單欄位不會比格子寬，日期欄位拿掉 iOS 原生外觀', async () => {
  const { call, login } = setup();
  await login('boss');
  const page = await call('GET', '/admin/contracts/page');
  assert.match(page.text, /\.form-row > div \{ flex: 1; min-width: min\(150px, 100%\); \}/);
  assert.match(page.text, /input\[type=date\][^{]*\{ -webkit-appearance: none; appearance: none;/);
  assert.match(page.text, /function escHtml\(/);
  assert.doesNotMatch(page.text, /（可打字搜尋）/);
});
