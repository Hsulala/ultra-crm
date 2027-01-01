import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { wrap } from '../src/lib/db.js';
import { runImport } from '../src/services/legacy.js';
import { applyPlan, snapshot } from '../src/services/legacySync.js';
import { buildPlan, membershipEnd } from '../../app/static/legacy-sync.mjs';
import { membershipEnd as serverEnd } from '../src/services/revenue.js';

const TODAY = '2027-01-01';
const contract = (no, o = {}) => ({ contract_no: no, coach: 'NICK', course_type: 'strength', purchase_date: '2026-09-01', unit_price: 1000, total_sessions: 10, status: 'active', students: ['王'], note: null, sessions: [], ...o });
const rev = (o = {}) => ({ entry_date: '2026-10-01', item_category: 'beverage', item_name: '水', customer_name: null, coach: null, payment_method: '現金', amount: 20, note: null, ...o });
const bundle = (contracts, revenue = []) => ({ format: 'ultra-legacy-v1', staff_coaches: ['NICK'], venue_coaches: ['ELSA'], contracts, revenue, issues: [] });

async function setup(first) {
  const binding = createSqliteBinding();
  const sql = binding.sqlite;
  sql.exec(migrationsSql());
  sql.exec("INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', 'x', 'super_admin')");
  const db = wrap(binding);
  await runImport(db, first, { batch: 'legacy-1', clearExisting: false, commit: true });
  const snap = async () => {
    const out = {};
    for (const p of ['marks', 'contracts', 'members', 'venue_coaches', 'revenue']) out[p] = JSON.parse(await snapshot(db, p));
    out.sessions = JSON.parse(await snapshot(db, 'sessions')).rows;
    return out;
  };
  let n = 0;
  const sync = async (b) => { const r = buildPlan(b, await snap(), TODAY); n += 1; await applyPlan(db, r.plan, { batch: `sync-${n}`, adminId: 1 }); return r.report; };
  const one = (q) => Object.values(sql.prepare(q).get())[0];
  return { db, sql, snap, sync, one };
}
const s = (no, date, raw) => (raw ? { no, date, raw } : { no, date });
const old = bundle([contract('00001', { sessions: [s(1, '2026-10-01'), s(2, null, '1.32')] })], [rev(), rev(), rev({ item_category: 'coaching', item_name: '1V1', customer_name: '王', coach: 'NICK', amount: 10000, note: '00001' })]);

test('補資料：只補缺的堂數、合約、營收，再跑一次就沒有要補的', async () => {
  const { sync, one } = await setup(old);
  const next = bundle([
    contract('00001', { sessions: [s(1, '2026-10-01'), s(2, null, '1.32'), s(3, '2026-11-05')] }),
    contract('00002', { coach: 'GUY', students: ['王', '李'], purchase_date: '2026-12-01', sessions: [s(1, '2026-12-02'), s(2, '2027-12-30')] }),
  ], [...old.revenue, rev(), rev({ entry_date: '2026-12-01', item_category: 'coaching', item_name: '1V2', customer_name: '王/李', coach: 'GUY', amount: 5000, note: '2' })]);
  const r = await sync(next);
  assert.deepEqual([r.contracts, r.sessions, r.students, r.revenue, r.revenue_sum], [1, 3, 1, 2, 5020]);
  assert.equal(r.last_session, '2026-10-01');
  assert.equal(one("SELECT used_sessions FROM contracts WHERE contract_no = '00001'"), 3);
  assert.equal(one("SELECT count(*) FROM contract_sessions WHERE session_date > '2027-01-01'"), 0, '未來日期不寫成日期');
  assert.equal(one("SELECT raw_value FROM contract_sessions s JOIN contracts c ON c.id = s.contract_id WHERE contract_no = '00002' AND session_no = 2"), '2027-12-30');
  assert.equal(one("SELECT count(*) FROM members WHERE name = '王'"), 1);
  assert.equal(one("SELECT count(*) FROM contract_members cm JOIN contracts c ON c.id = cm.contract_id WHERE contract_no = '00002'"), 2);
  assert.equal(one("SELECT v.name FROM contracts c JOIN venue_rental_coaches v ON v.id = c.venue_coach_id WHERE contract_no = '00002'"), 'GUY');
  assert.equal(one("SELECT c.contract_no FROM revenue_details r JOIN contracts c ON c.id = r.contract_id WHERE r.amount = 5000"), '00002');
  assert.equal(one("SELECT count(*) FROM contracts WHERE import_batch LIKE '%#%'"), 0);
  const again = await sync(next);
  assert.deepEqual([again.contracts, again.sessions, again.students, again.revenue], [0, 0, 0, 0]);
});

test('補資料：系統裡改過、自己登記的不覆蓋也不重複', async () => {
  const { sql, sync, one } = await setup(old);
  sql.exec("UPDATE contract_sessions SET session_date = '2026-10-02' WHERE session_no = 1"); // 系統改過日期
  sql.exec("INSERT INTO contract_sessions (contract_id, session_no, session_date, booking_id) VALUES (1, 3, '2026-11-05', 9)"); // 教練簽到
  sql.exec('UPDATE contracts SET used_sessions = 7');
  sql.exec("INSERT INTO revenue_details (entry_date, item_category, item_name, payment_method, amount, entered_by_id) VALUES ('2026-11-05', 'custom', '水 600ml', '現金', 20, 1)");
  sql.exec("INSERT INTO contracts (coach_id, purchase_date, unit_price, total_sessions) VALUES (1, '2026-12-02', 900, 5)");
  sql.exec('INSERT INTO contract_members SELECT 2, id FROM members WHERE name = \'王\'');
  const r = await sync(bundle([
    contract('00001', { sessions: [s(1, '2026-10-01'), s(2, null, '1.32'), s(3, '2026-11-01'), s(4, '2026-11-05')] }),
    contract('00009', { purchase_date: '2026-12-01', total_sessions: 5, sessions: [s(1, '2026-12-03')] }), // 系統直接建的同一份合約，沒填編號
  ], [...old.revenue, rev({ entry_date: '2026-11-05' })]));
  assert.equal(r.contracts, 0);
  assert.equal(r.revenue, 0);
  assert.equal(r.sessions, 2); // 11/01 和 12/03；11/05 已由教練簽到
  assert.equal(one("SELECT session_date FROM contract_sessions WHERE contract_id = 1 AND session_no = 1"), '2026-10-02');
  assert.equal(one('SELECT count(*) FROM contract_sessions WHERE contract_id = 1 AND session_no = 3'), 1, '堂次不重複');
  assert.equal(one('SELECT used_sessions FROM contracts WHERE id = 1'), 7);
  assert.equal(r.review.length, 2);
});

test('補資料：同編號的兩份合約分得開；換人的不匯入；退費會更新', async () => {
  const first = bundle([contract('00001'), contract('00001', { students: ['李'], purchase_date: '2026-09-09' }), contract('00005', { students: ['趙'] })]);
  const { sync, one } = await setup(first);
  const r = await sync(bundle([
    contract('00001', { students: ['李'], purchase_date: '2026-09-09', sessions: [s(1, '2026-12-01')] }), contract('00001', { status: 'refunded' }),
    contract('00005', { students: ['孫'], purchase_date: '2026-12-09' }),
  ]));
  assert.deepEqual([r.contracts, r.sessions, r.refunded, r.students], [0, 1, 1, 0]);
  assert.equal(one("SELECT m.name FROM contract_sessions s JOIN contract_members cm ON cm.contract_id = s.contract_id JOIN members m ON m.id = cm.member_id"), '李');
  assert.equal(one("SELECT m.name FROM contracts c JOIN contract_members cm ON cm.contract_id = c.id JOIN members m ON m.id = cm.member_id WHERE c.status = 'refunded'"), '王');
});

test('補資料：新的會籍收款延長會籍、建立新會員；系統已經到更晚的不動', async () => {
  const { sql, sync, one } = await setup(old);
  sql.exec("INSERT INTO members (member_no, name, role, membership_start_date, membership_active_until) VALUES ('UF0100', '甲', 'student', '2026-06-01', '2026-12-10'), ('UF0101', '乙', 'student', '2026-06-01', '2027-12-31')");
  const m = (customer_name, entry_date, item_name, note) => rev({ item_category: 'membership', customer_name, entry_date, item_name, note, amount: 600 });
  const r = await sync(bundle(old.contracts, [...old.revenue, m('甲', '2026-12-01', '單月會籍', '251'), m('乙', '2026-12-01', '單月會籍', '252'), m('丙', '2026-11-15', '單月會籍', '253'), m('丙', '2026-12-10', '單月會籍', '253'), m('丙', '2026-12-10', '製卡費', '253')]));
  assert.equal(r.memberships, 2);
  const get = (n) => ({ ...sql.prepare('SELECT membership_start_date AS a, membership_active_until AS b, membership_card_no AS c FROM members WHERE name = ?').get(n) });
  assert.deepEqual(get('甲'), { a: '2026-06-01', b: '2027-01-10', c: '251' });
  assert.deepEqual(get('乙'), { a: '2026-06-01', b: '2027-12-31', c: null });
  assert.deepEqual(get('丙'), { a: '2026-11-15', b: '2027-01-14', c: '253' });
  assert.equal(one("SELECT member_no FROM members WHERE name = '丙'"), 'UF0102');
  // 補登更早的收款（2 月買半年、系統已有 7 月買的單月）：不會疊加成更晚
  sql.exec("INSERT INTO members (member_no, name, role, membership_start_date, membership_active_until) VALUES ('UF0200', '丁', 'student', '2026-07-01', '2026-07-31')");
  sql.exec("INSERT INTO revenue_details (entry_date, item_category, item_name, customer_name, payment_method, amount, entered_by_id) VALUES ('2026-07-01', 'membership', '單月會籍', '丁', '現金', 600, 1)");
  await sync(bundle(old.contracts, [...old.revenue, m('丁', '2026-02-10', '半年會籍', '254')]));
  assert.deepEqual(get('丁'), { a: '2026-02-10', b: '2026-08-09', c: '254' });
  for (const [d, n] of [['2026-01-31', 1], ['2026-08-31', 6], ['2028-02-29', 12]]) assert.equal(membershipEnd(d, n), serverEnd(d, n));
});

test('補資料：試跑後資料有變動就整批不寫入', async () => {
  const { db, sql, snap, one } = await setup(old);
  const { plan } = buildPlan(bundle([...old.contracts, contract('00002')]), await snap(), TODAY);
  sql.exec("INSERT INTO members (member_no, name) VALUES ('X', 'x')");
  await assert.rejects(applyPlan(db, plan, { batch: 'sync-x', adminId: 1 }), /重新試跑/);
  assert.equal(one('SELECT count(*) FROM contracts'), 1);
  await assert.rejects(applyPlan(db, { ...plan, revenue: [{ entry_date: 'x' }] }, { batch: 'sync-x', adminId: 1 }), /不正確/);
});

test('補資料的網址：沒登入不能看，也不能寫入', async () => {
  const { default: worker } = await import('../src/index.js');
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const get = (path, o) => worker.fetch(new Request(`http://ultra.test${path}`, { redirect: 'manual', ...o }), env, { waitUntil() {} });
  assert.notEqual((await get('/admin/legacy-sync/snapshot/members')).status, 200);
  assert.notEqual((await get('/admin/legacy-sync', { method: 'POST', body: '{}' })).status, 200);
});
