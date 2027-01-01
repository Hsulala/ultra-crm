// 教練也會輪櫃檯：教練帳號可以收款、管合約、會員、現金對帳；店長以上的功能照樣打不開。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { taipeiToday } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1

async function setup(username = 'nick') {
  const DB = createSqliteBinding();
  const sql = DB.sqlite;
  sql.exec(migrationsSql());
  sql.exec(`INSERT INTO members (id, member_no, name, role) VALUES (1, 'C1', 'NICK', 'coach'), (2, 'C2', 'YOKO', 'coach'), (3, 'UF0001', '甲', 'student'), (4, 'UF0002', '乙', 'student');
    INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('nick', '${HASH}', 'coach', 1), ('nolink', '${HASH}', 'coach', NULL), ('owner', '${HASH}', 'super_admin', NULL);
    INSERT INTO contracts (id, contract_no, coach_id, purchase_date, unit_price, total_sessions, used_sessions) VALUES (1, 'A1', 1, '2026-09-01', 1000, 10, 1), (2, 'A2', 2, '2026-09-01', 1000, 10, 1);
    INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (2, 4);
    INSERT INTO inbody_records (member_id, measured_on, weight) VALUES (3, '2026-09-02', 61.5), (4, '2026-09-02', 72.5)`);
  const env = { DB, SESSION_SECRET_KEY: 's'.repeat(40) };
  let cookie = '';
  const call = async (method, path, json) => {
    const headers = { cookie, ...(json ? { 'content-type': 'application/json' } : {}) };
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers, body: json && JSON.stringify(json), redirect: 'manual' }), env);
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* 頁面 */ }
    return { status: res.status, text, data };
  };
  const res = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `username=${username}&password=legacy-pass-1`, redirect: 'manual' }), env);
  cookie = res.headers.get('set-cookie').split(';')[0];
  return { sql, call };
}

test('教練可以收款：收款頁有表單，登記後出現在今日收款，記在自己名下', async () => {
  const { sql, call } = await setup();
  assert.match((await call('GET', '/admin/sales/page')).text, /id="re-submit"/);
  assert.equal((await call('GET', '/admin/contracts/options')).data.length, 2);
  assert.equal((await call('GET', '/admin/members/names')).status, 200);
  const sale = await call('POST', '/admin/revenue', { entry_date: taipeiToday(), item_category: 'beverage', item_name: '蛋白飲', payment_method: '現金', amount: 80 });
  assert.equal(sale.status, 200);
  assert.equal(sql.prepare('SELECT entered_by_id FROM revenue_details').get().entered_by_id, 1);
  assert.match((await call('GET', '/admin/sales/page')).text, /今日收款（共 1 筆）[\s\S]*蛋白飲/);
});

test('教練的總覽也有今日工作台，可以直接收款；看不到營收金額，也不能取消別人的課', async () => {
  const { sql, call } = await setup();
  sql.exec(`INSERT INTO bookings (id, coach_id, contract_id, slot_date, slot_start_time, area, status) VALUES (1, 1, 1, '${taipeiToday()}', '10:00:00', 'strength', 'booked'), (2, 2, 2, '${taipeiToday()}', '10:00:00', 'strength', 'booked')`);
  const home = (await call('GET', '/admin/')).text;
  assert.match(home, /今日工作台[\s\S]*id="re-submit"[\s\S]*現金結帳狀態[\s\S]*今日收款/);
  assert.doesNotMatch(home, /今日營收|本月營收|看完整營收報表/);
  assert.match(home, /cancelBooking\(1\)/);
  assert.doesNotMatch(home, /cancelBooking\(2\)/);
});

test('教練可以新增、修改合約，並把收款掛到合約', async () => {
  const { sql, call } = await setup();
  const made = await call('POST', '/admin/contracts', { coach_id: 1, member_ids: [4], purchase_date: '2026-10-01', unit_price: 1200, total_sessions: 20 });
  assert.equal(made.status, 200);
  const edit = await call('POST', `/admin/contracts/${made.data.id}`, { coach_id: 1, member_ids: [4], course_type: 'strength', purchase_date: '2026-10-01', unit_price: 1200, total_sessions: 24, used_sessions: 0, status: 'active' });
  assert.equal(edit.status, 200);
  assert.equal(sql.prepare('SELECT total_sessions AS n FROM contracts WHERE id = ?').get(made.data.id).n, 24);
  assert.equal((await call('GET', `/admin/contracts/${made.data.id}/unlinked-revenue`)).status, 200);
});

test('店長以上的功能教練還是打不開，選單也沒有入口', async () => {
  const { call } = await setup();
  const home = (await call('GET', '/admin/')).text;
  for (const path of ['/admin/revenue/page', '/admin/settings/items/page', '/admin/accounts/page', '/admin/legacy-import/page']) {
    assert.equal((await call('GET', path)).status, 403, path);
    assert.ok(!home.includes(`href="${path}"`), path);
  }
  for (const path of ['/admin/revenue/1/delete', '/admin/schedule/publish', '/admin/cash/settings/float', '/admin/cash/closings/1/void', '/admin/accounts', '/admin/settings/items']) {
    assert.equal((await call('POST', path, {})).status, 403, path);
  }
  assert.doesNotMatch(home, /今日營收|本月營收/);
});

test('體驗課：教練可以約，只能取消自己的；場租預約仍由店長或櫃台取消', async () => {
  const { sql, call } = await setup();
  const trial = (coachId, time) => call('POST', '/admin/trial-bookings', { coach_id: coachId, area: 'strength', slot_date: '2099-01-05', slot_start_time: time, customer_name: '體驗', payment_method: '現金', fee: 500 });
  const mine = await trial(1, '10:00:00');
  const other = await trial(2, '11:00:00');
  assert.equal(mine.status, 200); assert.equal(other.status, 200);
  assert.equal((await call('POST', `/admin/trial-bookings/${other.data.id}/cancel`)).status, 403);
  assert.equal((await call('POST', `/admin/trial-bookings/${mine.data.id}/cancel`)).status, 200);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM trial_bookings WHERE status = 'booked'").get().n, 1);
  assert.equal((await call('POST', '/admin/venue-bookings/1/cancel')).status, 403);
});

test('會員詳細頁：教練只看得到自己學員的 InBody；沒設定對應教練的帳號也打得開頁面', async () => {
  const { call } = await setup();
  assert.match((await call('GET', '/admin/members/3/page')).text, /61\.5/);
  const other = (await call('GET', '/admin/members/4/page')).text;
  assert.doesNotMatch(other, /72\.5/);
  assert.match(other, /教練只看得到自己學員的 InBody/);
  const nolink = await setup('nolink');
  const page = await nolink.call('GET', '/admin/members/3/page');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /61\.5/);
  const owner = await setup('owner');
  assert.match((await owner.call('GET', '/admin/members/4/page')).text, /72\.5/);
});

test('帳號清單在手機變成卡片（table.stack）', async () => {
  const { call } = await setup('owner');
  assert.match((await call('GET', '/admin/accounts/page')).text, /帳號清單[\s\S]*<table class="stack">/);
});
