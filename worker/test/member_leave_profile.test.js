// 會籍請假、會員電話備註、會員詳細頁、續約追蹤的自動測試。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';

const LEGACY_HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const DAY = 86400_000;
const NOON = Date.parse('2026-12-10T04:00:00Z'); // 台北 2026-12-10 12:00

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('desk', '${LEGACY_HASH}', 'front_desk')`);
  sql.exec("INSERT INTO members (id, member_no, name, role) VALUES (1, 'C1', 'NICK', 'coach')");
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('nick', '${LEGACY_HASH}', 'coach', 1)`);
  // 2 甲：會籍到年底、有 LINE、有電話；3 乙：只有教練課合約（沒有會籍）；4 丙：會籍 12/20 到期；5 丁：會籍 12/01 已到期
  sql.exec(`INSERT INTO members (id, member_no, name, role, line_user_id, phone, membership_start_date, membership_active_until) VALUES
    (2, 'UF0001', '甲會員', 'student', 'line-1', '0912-345-678', '2026-09-01', '2026-12-31'),
    (3, 'UF0002', '乙學員', 'student', NULL, NULL, NULL, NULL),
    (4, 'UF0003', '丙會員', 'student', NULL, '0922000111', '2026-11-20', '2026-12-20'),
    (5, 'UF0004', '丁過期', 'student', NULL, NULL, '2026-11-01', '2026-12-01')`);
  // A1：乙剩 1 堂；A2：甲剩 8 堂
  sql.exec("INSERT INTO contracts (id, contract_no, coach_id, purchase_date, unit_price, total_sessions, used_sessions) VALUES (1, 'A1', 1, '2026-09-01', 1000, 10, 9), (2, 'A2', 1, '2026-11-01', 1200, 10, 2)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (2, 2)');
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
  const until = (id) => sql.prepare('SELECT membership_active_until AS u FROM members WHERE id = ?').get(id).u;
  return { sql, call, login, until };
}

const leave = (start_date, end_date, reason = 'abroad', note = null) => ({ json: { start_date, end_date, reason, note } });

test('請假：到期日順延請假天數（含頭尾）；重疊、超出會籍、沒有會籍、原因錯誤都會擋', async () => {
  const { call, login, until } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    const r = await call('POST', '/admin/members/2/leaves', leave('2026-12-12', '2026-12-25', 'abroad', '外派日本'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { days: 14, membership_active_until: '2027-01-14' });
    assert.equal(until(2), '2027-01-14');
    const bad = async (id, body, pattern) => {
      const res = await call('POST', `/admin/members/${id}/leaves`, body);
      assert.equal(res.status, 400, JSON.stringify(res.data));
      if (pattern) assert.match(res.data.detail, pattern);
    };
    await bad(2, leave('2026-12-20', '2026-12-28'), /重疊/);
    await bad(2, leave('2026-08-01', '2026-08-05'), /會籍從 2026-09-01 開始/);
    await bad(2, leave('2027-02-01', '2027-02-05'), /會籍到 2027-01-14/);
    await bad(2, leave('2026-12-28', '2026-12-27'), /結束日不能早於開始日/);
    await bad(2, leave('2027-01-01', '2028-01-05'), /最多一年/);
    await bad(2, leave('2026-12-27', '2026-12-28', 'vacation'), /原因/);
    await bad(3, leave('2026-12-12', '2026-12-13'), /沒有會籍/);
    assert.equal(until(2), '2027-01-14'); // 擋下來的都沒改到
  } finally { setClock(null); }
});

test('銷假：提前回來依實際天數重算；回來日晚於結束日要擋；刪除會把順延扣回', async () => {
  const { call, login, until, sql } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    await call('POST', '/admin/members/2/leaves', leave('2026-12-12', '2026-12-25', 'injury'));
    const id = sql.prepare('SELECT id FROM membership_leaves').get().id;
    // 12/18 回來：實際請 12/12～12/17 共 6 天，多延的 8 天扣回
    setClock(() => NOON + 8 * DAY);
    const tooLate = await call('POST', `/admin/members/2/leaves/${id}/end`, { json: { return_date: '2026-12-27' } });
    assert.equal(tooLate.status, 400);
    assert.match(tooLate.data.detail, /不用銷假/);
    const end = await call('POST', `/admin/members/2/leaves/${id}/end`, { json: { return_date: '2026-12-18' } });
    assert.equal(end.status, 200);
    assert.deepEqual([end.data.days, end.data.membership_active_until], [6, '2027-01-06']);
    const row = sql.prepare('SELECT * FROM membership_leaves WHERE id = ?').get(id);
    assert.deepEqual([row.end_date, row.planned_end_date, row.extended_days, Boolean(row.ended_early_at)], ['2026-12-17', '2026-12-25', 6, true]);
    // 刪除：6 天扣回，回到原本的 12/31
    const del = await call('POST', `/admin/members/2/leaves/${id}/delete`);
    assert.equal(del.status, 200);
    assert.equal(until(2), '2026-12-31');
    assert.equal(sql.prepare('SELECT count(*) AS n FROM membership_leaves').get().n, 0);
    // 還沒開始就銷假（回來日 ≤ 開始日）＝整筆取消
    await call('POST', '/admin/members/2/leaves', leave('2026-12-24', '2026-12-30'));
    assert.equal(until(2), '2027-01-07');
    const id2 = sql.prepare('SELECT id FROM membership_leaves').get().id;
    const cancel = await call('POST', `/admin/members/2/leaves/${id2}/end`, { json: { return_date: '2026-12-24' } });
    assert.equal(cancel.data.cancelled, true);
    assert.equal(until(2), '2026-12-31');
  } finally { setClock(null); }
});

test('之前會籍期間的請假只留紀錄、不能再改；別人的請假編號也改不到', async () => {
  const { call, login, sql, until } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    sql.exec("INSERT INTO membership_leaves (id, member_id, start_date, end_date, planned_end_date, reason, extended_days) VALUES (50, 2, '2026-03-01', '2026-03-10', '2026-03-10', 'other', 10)");
    const res = await call('POST', '/admin/members/2/leaves/50/delete');
    assert.equal(res.status, 400);
    assert.match(res.data.detail, /之前會籍期間/);
    assert.equal((await call('POST', '/admin/members/4/leaves/50/delete')).status, 404);
    assert.equal(until(2), '2026-12-31');
    // 詳細頁：舊紀錄看得到，但沒有刪除按鈕
    const page = await call('GET', '/admin/members/2/page');
    assert.match(page.text, /2026-03-01 ～ 2026-03-10/);
    assert.doesNotMatch(page.text, /deleteLeave\(50\)/);
  } finally { setClock(null); }
});

test('請假中：進館掃碼顯示請假、久未到訪名單不列、會員卡顯示請假；教練可銷假但不能登記', async () => {
  const { call, login, sql } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    await call('POST', '/admin/members/4/leaves', leave('2026-12-08', '2026-12-15', 'injury')); // 丙：今天在請假
    await call('POST', '/admin/members/2/leaves', leave('2026-12-08', '2026-12-12'));          // 甲：今天也在請假
    // 久未到訪：丙、甲都請假中不列；丁已過期本來就不列
    const page = await call('GET', '/admin/checkin/page');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /丙會員|甲會員/);
    // 甲來了：掃碼結果帶請假資訊，櫃台可以一鍵銷假
    const scan = await call('POST', '/admin/checkin/manual', { json: { member_id: 2 } });
    assert.equal(scan.status, 200);
    assert.equal(scan.data.leave.start_date, '2026-12-08');
    assert.equal(scan.data.leave.end_date, '2026-12-12');
    // 會員卡（LIFF）
    const card = await call('GET', '/api/liff/membership-card', { headers: { 'X-Dev-Line-User-Id': 'line-1' } });
    assert.deepEqual(card.data.leave, { start_date: '2026-12-08', end_date: '2026-12-12', days: 5 });
    // 教練顧櫃台：可以銷假，不能登記新的請假
    await login('nick');
    const leaveId = scan.data.leave.id;
    assert.equal((await call('POST', '/admin/members/2/leaves', leave('2027-01-10', '2027-01-12'))).status, 403);
    const end = await call('POST', `/admin/members/2/leaves/${leaveId}/end`, { json: {} }); // 不填＝今天回來
    assert.equal(end.status, 200);
    assert.equal(sql.prepare('SELECT end_date FROM membership_leaves WHERE id = ?').get(leaveId).end_date, '2026-12-09');
    assert.equal(end.data.membership_active_until, '2027-01-02'); // 12/31 + 2 天（12/08～12/09）
    // 銷假後的卡片不再顯示請假
    assert.equal((await call('GET', '/api/liff/membership-card', { headers: { 'X-Dev-Line-User-Id': 'line-1' } })).data.leave, null);
  } finally { setClock(null); }
});

test('會員名單：可用電話搜尋（有沒有分隔號都行）、篩選請假中、續約追蹤列出快到期與快上完的人', async () => {
  const { call, login } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    for (const q of ['0912345', '345-678', '0912 345 678']) {
      const res = await call('GET', `/admin/members/page?q=${encodeURIComponent(q)}`);
      assert.match(res.text, /甲會員/, q);
      assert.doesNotMatch(res.text, /丙會員/, q);
    }
    // 數字太短不比對電話（避免打「1」就跳出一堆人）
    assert.doesNotMatch((await call('GET', '/admin/members/page?q=12')).text, /甲會員/);
    // 續約追蹤：丙 12/20 到期（剩 10 天）、丁 12/01 到期（過期 9 天）、乙的 A1 剩 1 堂；甲 12/31 到期超過 14 天不列
    const page = (await call('GET', '/admin/members/page')).text;
    const watch = page.slice(page.indexOf('續約追蹤'), page.indexOf('會員名單（共'));
    assert.match(watch, /丙會員[\s\S]*剩 10 天/);
    assert.match(watch, /丁過期[\s\S]*過期 9 天/);
    assert.match(watch, /乙學員[\s\S]*剩 1 堂/);
    assert.doesNotMatch(watch, /甲會員/);
    // 請假中篩選
    await call('POST', '/admin/members/4/leaves', leave('2026-12-09', '2026-12-12'));
    const onLeave = (await call('GET', '/admin/members/page?kind=on_leave')).text;
    const list = onLeave.slice(onLeave.indexOf('會員名單（共'));
    assert.match(list, /丙會員/);
    assert.doesNotMatch(list, /甲會員|乙學員/);
  } finally { setClock(null); }
});

test('會員詳細頁：一頁看到會籍、請假、合約剩餘、付款；可改電話與備註；新學員建合約時電話會存', async () => {
  const { call, login, sql } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    await call('POST', '/admin/revenue', { json: { entry_date: '2026-12-09', item_category: 'beverage', item_name: '高蛋白飲', payment_method: '現金', amount: 120, customer_name: '甲會員' } });
    await call('POST', '/admin/revenue', { json: { entry_date: '2026-11-01', item_category: 'coaching', item_name: '1V1PT*10', payment_method: '匯款', amount: 12000, contract_id: 2 } });
    await call('POST', '/admin/members/2/leaves', leave('2026-12-20', '2026-12-22', 'abroad', '去東京'));
    const edit = await call('POST', '/admin/members/2/profile', { json: { name: '甲會員', phone: '0911-222-333', note: '左膝舊傷 <b>注意</b>' } });
    assert.equal(edit.status, 200);
    assert.equal(edit.data.phone, '0911-222-333');
    const page = await call('GET', '/admin/members/2/page');
    assert.equal(page.status, 200);
    const t = page.text;
    assert.match(t, /<title>甲會員 - 會員 - Ultra Fitness 後台<\/title>/);
    assert.match(t, /0911-222-333/);
    assert.match(t, /左膝舊傷 &lt;b&gt;注意&lt;\/b&gt;/);
    assert.match(t, /2026-09-01 ～ <b>2027-01-03<\/b>/); // 12/31 + 3 天請假
    assert.match(t, /含請假順延 3 天/);
    assert.match(t, /2026-12-20 ～ 2026-12-22[\s\S]*去東京/);
    assert.match(t, /<span class="big">8<\/span> 堂剩餘/);
    assert.match(t, /高蛋白飲/);
    assert.match(t, /1V1PT\*10/);
    // 會員編號不能跟別人重複、姓名不能空白
    assert.equal((await call('POST', '/admin/members/2/profile', { json: { name: '甲會員', member_no: 'UF0002' } })).status, 400);
    assert.equal((await call('POST', '/admin/members/2/profile', { json: { name: '  ' } })).status, 400);
    assert.equal((await call('GET', '/admin/members/999/page')).status, 404);
    // 合約頁「新學員」填的電話會存進會員資料
    const k = await call('POST', '/admin/contracts', { json: { coach_id: 1, purchase_date: '2026-12-10', unit_price: 1500, total_sessions: 12, new_student_name: '戊新生', new_student_phone: '0955-666-777' } });
    assert.equal(k.status, 200, JSON.stringify(k.data));
    assert.equal(sql.prepare("SELECT phone FROM members WHERE name = '戊新生'").get().phone, '0955-666-777');
    // 新增會員也能填電話
    const m = await call('POST', '/admin/members', { json: { name: '己會員', role: 'student', phone: '0966111222' } });
    assert.equal(m.data.phone, '0966111222');
  } finally { setClock(null); }
});

test('手動點名可用電話搜尋', async () => {
  const { call, login } = setup();
  await login('desk');
  assert.deepEqual((await call('GET', '/admin/checkin/search?q=0922-000')).data.map((m) => m.name), ['丙會員']);
  assert.deepEqual((await call('GET', '/admin/checkin/search?q=345678')).data.map((m) => m.name), ['甲會員']);
});
