// 訂金／尾款／分期：品項只留商品本身，收款用「收款類型」記在同一份合約底下。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';

const LEGACY_HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW';

async function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${LEGACY_HASH}', 'super_admin')`);
  sql.exec("INSERT INTO members (id, member_no, name, role) VALUES (1, 'C1', 'NICK', 'coach'), (2, 'S1', '小明', 'student')");
  sql.exec("INSERT INTO contracts (id, contract_no, coach_id, purchase_date, unit_price, total_sessions) VALUES (1, 'A1', 1, '2026-11-02', 1575, 36)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 2)');
  const form = new URLSearchParams({ username: 'owner', password: 'legacy-pass-1' }).toString();
  const login = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, redirect: 'manual' }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, path, json) => {
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: { cookie, ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined, redirect: 'manual' }), env);
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, data, text };
  };
  return { call };
}

const entry = (over) => ({ entry_date: '2026-11-02', item_category: 'coaching', item_name: '1V1PT*36(1575)', payment_method: '匯款', amount: 6700, ...over });

test('訂金、尾款記在同一份合約：應收／已收／未收自動算', async () => {
  const { call } = await setup();
  assert.equal((await call('POST', '/admin/revenue', entry({ payment_kind: 'deposit', contract_id: 1 }))).data.payment_kind, 'deposit');
  let options = (await call('GET', '/admin/contracts/options')).data;
  assert.deepEqual([options[0].due, options[0].paid, options[0].unpaid], [56700, 6700, 50000]);
  assert.equal(options[0].students, '小明');
  assert.equal((await call('POST', '/admin/revenue', entry({ payment_kind: 'balance', contract_id: 1, amount: 50000 }))).status, 200);
  options = (await call('GET', '/admin/contracts/options')).data;
  assert.equal(options[0].unpaid, 0);
  const page = await call('GET', '/admin/contracts/page');
  assert.match(page.text, /應收 56,700/);
  assert.match(page.text, /已收 56,700/);
});

test('收款類型不正確、合約不存在都會被擋；沒指定類型就是全額', async () => {
  const { call } = await setup();
  assert.equal((await call('POST', '/admin/revenue', entry({ payment_kind: 'bogus' }))).status, 400);
  assert.equal((await call('POST', '/admin/revenue', entry({ contract_id: 99 }))).status, 400);
  assert.equal((await call('POST', '/admin/revenue', entry({}))).data.payment_kind, 'full');
});

test('雙向掛合約：先收款後建合約，可從收款端或合約端事後掛上，也能取消', async () => {
  const { call } = await setup();
  const dep = (await call('POST', '/admin/revenue', entry({ customer_name: '小明' }))).data;
  assert.equal((await call('GET', '/admin/contracts/options')).data[0].paid, 0);
  // 合約端：小明這筆排最前面
  const list = (await call('GET', '/admin/contracts/1/unlinked-revenue')).data;
  assert.equal(list[0].id, dep.id);
  assert.equal(list[0].match, true);
  // 收款端掛上並標成訂金
  assert.equal((await call('POST', `/admin/revenue/${dep.id}/contract`, { contract_id: 1, payment_kind: 'deposit' })).status, 200);
  assert.equal((await call('GET', '/admin/contracts/options')).data[0].paid, 6700);
  assert.equal((await call('GET', '/admin/contracts/1/unlinked-revenue')).data.length, 0);
  // 收款日期是 2026-11-02：看那個月的營收頁（不看「這個月」，測試才不會跟著日期過期）
  assert.match((await call('GET', '/admin/revenue/page?ym=2026-11')).text, /#A1/);
  // 取消
  assert.equal((await call('POST', `/admin/revenue/${dep.id}/contract`, { contract_id: null })).status, 200);
  assert.equal((await call('GET', '/admin/contracts/options')).data[0].paid, 0);
  assert.equal((await call('POST', `/admin/revenue/${dep.id}/contract`, { contract_id: 99 })).status, 400);
});
