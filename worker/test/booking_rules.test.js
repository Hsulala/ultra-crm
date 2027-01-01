// 約課規則：FREE（贈送的堂數）可以約、過去的日期、超過剩餘堂數、誰可以取消、學員自己約的限制，以及總覽的營收只給店長看。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { wrap } from '../src/lib/db.js';
import { createBooking } from '../src/services/bookings.js';
import { setClock } from '../src/lib/time.js';

const HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const NOON = Date.parse('2026-10-27T04:00:00Z'); // 台北 10/27 12:00

function setup(ctx) {
  setClock(() => NOON);
  ctx.after(() => setClock(null));
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  // 教練 1、2；學員 3、4
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'line-nick'), ('C2', 'YOKO', 'coach', 'line-yoko'),
    ('UF0001', '丙學員', 'student', 'line-3'), ('UF0002', '丁學員', 'student', 'line-4')`);
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('owner', '${HASH}', 'super_admin', NULL), ('boss', '${HASH}', 'manager', NULL),
    ('desk', '${HASH}', 'front_desk', NULL), ('nick', '${HASH}', 'coach', 1), ('nolink', '${HASH}', 'coach', NULL)`);
  sql.exec("INSERT INTO venue_rental_coaches (name, line_user_id) VALUES ('ELSA', 'line-elsa')");
  // 1：進行中，剩 2 堂；2：FREE，剩 3 堂；3：已退費；4：YOKO 的皮拉提斯 FREE
  sql.exec(`INSERT INTO contracts (contract_no, coach_id, course_type, status, purchase_date, unit_price, total_sessions, used_sessions) VALUES
    ('A1', 1, 'strength', 'active', '2026-10-01', 1000, 5, 3), ('F1', 1, 'strength', 'free', '2026-10-02', 0, 3, 0),
    ('R1', 1, 'strength', 'refunded', '2026-10-03', 1000, 5, 0), ('F2', 2, 'pilates', 'free', '2026-10-04', 0, 4, 0)`);
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 3), (2, 3), (3, 3), (4, 4)');
  const client = () => {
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
    return call;
  };
  const as = async (username) => { const call = client(); assert.equal((await call('POST', '/admin/login', { form: { username, password: 'legacy-pass-1' } })).status, 303); return call; };
  const line = (who, method, path, json) => client()(method, path, { json, headers: { 'X-Dev-Line-User-Id': who } });
  const count = (where) => sql.prepare(`SELECT count(*) n FROM bookings WHERE ${where}`).get().n;
  return { sql, as, line, count, db: wrap(binding) };
}
const at = (contract_id, slot_date, slot_start_time = '15:00:00', more = {}) => ({ coach_id: 1, contract_id, area: 'strength', slot_date, slot_start_time, ...more });

test('FREE 合約：教練清單看得到、LINE 和後台都約得成、簽到會扣堂；退費的還是不行', async (ctx) => {
  const { sql, as, line } = setup(ctx);
  const list = (await line('line-nick', 'GET', '/api/liff/class-records/active-contracts')).data;
  assert.deepEqual(list.map((x) => [x.contract_no, x.status, x.remaining_sessions]), [['F1', 'free', 3], ['A1', 'active', 2]]);

  const mine = await line('line-nick', 'POST', '/api/liff/bookings', at(2, '2026-10-27', '10:00:00')); // 今天稍早的時段：上完課才補約
  assert.equal(mine.status, 200, mine.text);
  const signed = await line('line-nick', 'POST', `/api/liff/signin/${mine.data.id}`, { status: 'completed' });
  assert.equal(signed.status, 200, signed.text);
  assert.equal(sql.prepare('SELECT used_sessions n FROM contracts WHERE id = 2').get().n, 1);

  const desk = await as('desk');
  const page = (await desk('GET', '/admin/')).text;
  const options = (name) => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(page)[1]);
  assert.deepEqual(options('CONTRACT_OPTIONS')['1'].map((o) => o.label), ['丙學員（剩2堂）', '丙學員（FREE・剩2堂）']);
  assert.deepEqual(options('PILATES_CONTRACT_OPTIONS').map((o) => o.label), ['丁學員（YOKO・FREE・剩4堂）']);
  assert.equal((await desk('POST', '/admin/bookings', { json: { coach_id: 1, contract_id: 2, slot_date: '2026-10-28', slot_start_time: '10:00:00' } })).status, 200);
  assert.equal((await desk('POST', '/admin/bookings', { json: { contract_id: 4, slot_date: '2026-10-28', slot_start_time: '10:00:00' } })).status, 200);
  const refunded = await desk('POST', '/admin/bookings', { json: { coach_id: 1, contract_id: 3, slot_date: '2026-10-28', slot_start_time: '11:00:00' } });
  assert.equal(refunded.status, 400);
  assert.match(refunded.data.detail, /退費/);
});

test('過去的日期：LINE 上不能約也不能改期過去；後台要再確認一次才補登', async (ctx) => {
  const { as, line, count } = setup(ctx);
  const past = await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-26'));
  assert.equal(past.status, 400);
  assert.equal(past.data.detail, '不能約已經過去的日期');
  assert.equal((await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-26', '15:00:00', { repeat_weeks: 2 }))).status, 400);
  assert.equal(count('1 = 1'), 0);
  const ok = await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-29'));
  assert.equal((await line('line-nick', 'POST', `/api/liff/bookings/${ok.data.id}/reschedule`, { slot_date: '2026-10-20', slot_start_time: '10:00:00' })).status, 400);
  assert.equal(count("slot_date = '2026-10-29' AND status = 'booked'"), 1);

  const desk = await as('desk');
  for (const [path, json] of [
    ['/admin/bookings', { coach_id: 1, contract_id: 1, slot_date: '2026-10-26', slot_start_time: '10:00:00' }],
    ['/admin/trial-bookings', { coach_id: 1, area: 'strength', slot_date: '2026-10-26', slot_start_time: '11:00:00', customer_name: '體驗者' }],
    ['/admin/venue-bookings', { venue_coach_id: 1, customer_name: '王先生', slot_date: '2026-10-26', slot_start_time: '11:00:00', slot_number: 1 }],
  ]) {
    const ask = await desk('POST', path, { json });
    assert.equal(ask.status, 409, path);
    assert.equal(ask.data.detail.confirm, 'allow_past');
    assert.match(ask.data.detail.message, /2026-10-26 已經過去了/);
    assert.equal((await desk('POST', path, { json: { ...json, allow_past: true } })).status, 200, path);
  }
  assert.equal(count("slot_date = '2026-10-26'"), 1);
});

test('超過剩餘堂數：先問一次，確認才約；已簽到、過去的不算進已約', async (ctx) => {
  const { sql, as, line, count } = setup(ctx);
  // 合約 1 剩 2 堂。昨天忘了簽的那堂不算「已經約好的」
  sql.exec("INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2026-10-26', '10:00:00', 'strength')");
  const first = await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-27'));
  assert.equal(first.status, 200, first.text);
  assert.equal((await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-29'))).status, 200);
  const ask = await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-30'));
  assert.equal(ask.status, 409);
  assert.equal(ask.data.detail.confirm, 'allow_over');
  assert.match(ask.data.detail.message, /剩 2 堂、已經約了 2 堂，再約就超過了/);
  assert.equal(count("slot_date = '2026-10-30'"), 0);
  assert.equal((await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-30', '15:00:00', { allow_over: true }))).status, 200);
  // 時段本來就被占走：直接說被占，不先問堂數
  const taken = await line('line-nick', 'POST', '/api/liff/bookings', at(1, '2026-10-30'));
  assert.equal(taken.status, 400);
  assert.match(taken.data.detail, /已經有其他預約/);
  // 改期不會多約一堂，不用問
  const moved = await line('line-nick', 'POST', `/api/liff/bookings/${first.data.id}/reschedule`, { slot_date: '2026-11-02', slot_start_time: '10:00:00' });
  assert.equal(moved.status, 200, moved.text);

  // 後台一樣先問；簽到後「約下一堂」也一樣
  const boss = await as('boss');
  const json = { coach_id: 1, contract_id: 1, slot_date: '2026-11-05', slot_start_time: '10:00:00' };
  assert.equal((await boss('POST', '/admin/bookings', { json })).data.detail.confirm, 'allow_over');
  assert.equal((await boss('POST', '/admin/bookings', { json: { ...json, allow_over: true } })).status, 200);
  sql.exec("UPDATE contracts SET used_sessions = 5 WHERE id = 1");
  const next = await line('line-nick', 'POST', `/api/liff/bookings/${moved.data.id}/next`);
  assert.equal(next.status, 409);
  assert.match(next.data.detail.message, /堂數已經用完/);
  const forced = await line('line-nick', 'POST', `/api/liff/bookings/${moved.data.id}/next`, { allow_over: true });
  assert.equal(forced.status, 200, forced.text);
  assert.equal(forced.data.slot_date, '2026-11-09');
});

test('重複約課：加上已經約好的會超過時先問一次，按取消就一堂都不建', async (ctx) => {
  const { line, count } = setup(ctx);
  const weeks = (n, more) => line('line-nick', 'POST', '/api/liff/bookings', at(2, '2026-10-28', '15:00:00', { repeat_weeks: n, ...more }));
  assert.equal((await line('line-nick', 'POST', '/api/liff/bookings', at(2, '2026-10-27'))).status, 200); // FREE 合約剩 3 堂，約掉 1
  const ask = await weeks(3);
  assert.equal(ask.status, 409);
  assert.match(ask.data.detail.message, /剩 3 堂、已經約了 1 堂，再約 3 堂就超過了/);
  assert.equal(count('contract_id = 2'), 1);
  const ok = await weeks(2);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.created.length, 2);
  const over = await weeks(3, { slot_date: '2026-11-11', allow_over: true });
  assert.equal(over.data.created.length, 3);
});

test('兩個請求同時約最後一堂：只會成功一個', async (ctx) => {
  const { db, count } = setup(ctx);
  const p = { contractId: 1, area: 'strength', coachId: 1, over: 'block' };
  assert.ok(await createBooking(db, { ...p, slotDate: '2026-10-28', slotTime: '10:00:00' }));
  // 兩邊都先看到「還能約 1 堂」，之後才各自寫入
  const slow = { ...db, first: async (sql, ...params) => { const r = await db.first(sql, ...params); await new Promise((ok) => { setImmediate(ok); }); return r; } };
  const out = await Promise.allSettled(['11:00:00', '12:00:00'].map((slotTime) => createBooking(slow, { ...p, slotDate: '2026-10-28', slotTime })));
  assert.deepEqual(out.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.match(out.find((x) => x.status === 'rejected').reason.message, /就超過了/);
  assert.equal(count('contract_id = 1'), 2);
});

test('學員自己約：只能約自己合約的教練、有空的時段、還沒開始的時間，而且不能超過堂數', async (ctx) => {
  const { sql, line } = setup(ctx);
  sql.exec("INSERT INTO schedules (work_date, shift, coach_id, status) VALUES ('2026-10-28', 'morning', 1, 'published'), ('2026-10-27', 'morning', 1, 'published'), ('2026-10-27', 'afternoon', 1, 'published')");
  const book = (json, who = 'line-3') => line(who, 'POST', '/api/liff/bookings', json);
  assert.equal((await book(at(1, '2026-10-28', '15:00:00'))).status, 200); // 只排早班，下午一樣約得到
  assert.equal((await book(at(1, '2026-10-28', '11:00:00'), 'line-4')).status, 403); // 不是他的合約
  assert.equal((await book(at(1, '2026-10-28', '11:00:00', { coach_id: 2 }))).status, 400); // 不是合約上的教練
  assert.equal((await book(at(1, '2026-10-28', '11:00:00', { area: 'pilates' }))).status, 400);
  assert.equal((await book(at(1, '2026-10-28', '15:00:00'))).status, 400); // 這個時段已經有課
  assert.equal((await book(at(1, '2026-10-28', '03:00:00'))).status, 400);
  assert.equal((await book(at(1, '2026-10-28', '11:30:00'))).status, 400);
  assert.equal((await book(at(1, '2026-10-27', '10:00:00'))).status, 400); // 今天已經過去的時段
  assert.equal((await book(at(1, '2026-10-20', '10:00:00'))).status, 400);
  assert.equal((await book(at(1, '2026-10-28', '11:00:00', { repeat_weeks: 2 }))).status, 400);
  assert.equal((await book(at(1, '2026-10-27', '13:00:00'))).status, 200);
  const full = await book(at(1, '2026-10-28', '12:00:00', { allow_over: true })); // 剩 2 堂都約了；學員帶 allow_over 也沒用
  assert.equal(full.status, 400);
  assert.match(full.data.detail, /就超過了/);
  // 教練只能用自己的名義約
  assert.equal((await line('line-yoko', 'POST', '/api/liff/bookings', at(2, '2026-10-28', '12:00:00'))).status, 403);
  // 場租教練：已經過去的時段不行
  const venue = (slot_date, slot_start_time) => line('line-elsa', 'POST', '/api/liff/venue-bookings', { customer_name: '林先生', slot_date, slot_start_time });
  assert.equal((await venue('2026-10-26', '15:00:00')).status, 400);
  assert.equal((await venue('2026-10-27', '11:00:00')).status, 400);
  assert.equal((await venue('2026-10-27', '15:00:00')).status, 200);
});

test('取消約課：教練帳號只能取消自己的，店長和櫃台都可以；場租教練的預約只有店長和櫃台能取消', async (ctx) => {
  const { sql, as } = setup(ctx);
  sql.exec(`INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 1, '2026-10-27', '15:00:00', 'strength'), (2, 4, '2026-10-27', '16:00:00', 'pilates'),
    (2, 4, '2026-10-27', '17:00:00', 'pilates'), (1, 1, '2026-10-27', '18:00:00', 'strength')`);
  sql.exec("INSERT INTO venue_bookings (venue_coach_id, customer_name, slot_date, slot_start_time, area, slot_number) VALUES (1, '王先生', '2026-10-27', '15:00:00', 'strength', 1)");
  const nick = await as('nick');
  const page = (await nick('GET', '/admin/')).text;
  assert.match(page, /cancelBooking\(1\)/);
  assert.doesNotMatch(page, /cancelBooking\(2\)/); // 別人的課不顯示取消鈕
  assert.doesNotMatch(page, /cancelVenueBooking\(1\)/);
  assert.equal((await nick('POST', '/admin/bookings/1/cancel')).status, 200);
  const other = await nick('POST', '/admin/bookings/2/cancel');
  assert.equal(other.status, 403);
  assert.match(other.data.detail, /只能取消自己的課/);
  assert.equal((await nick('POST', '/admin/bookings/999/cancel')).status, 404);
  assert.equal((await nick('POST', '/admin/venue-bookings/1/cancel')).status, 403);
  const nolink = await as('nolink');
  assert.match((await nolink('POST', '/admin/bookings/4/cancel')).data.detail, /還沒設定是哪位教練/);
  assert.doesNotMatch((await nolink('GET', '/admin/')).text, /class="grid-cancel"/);

  const desk = await as('desk');
  assert.match((await desk('GET', '/admin/')).text, /cancelBooking\(2\)/);
  assert.equal((await desk('POST', '/admin/bookings/2/cancel')).status, 200);
  assert.equal((await desk('POST', '/admin/venue-bookings/1/cancel')).status, 200);
  assert.equal((await (await as('boss'))('POST', '/admin/bookings/3/cancel')).status, 200);
});

test('總覽的營收金額只有店長以上看得到，教練和櫃台只看到約課數', async (ctx) => {
  const { sql, as } = setup(ctx);
  sql.exec("INSERT INTO revenue_details (entry_date, item_category, item_name, payment_method, amount, entered_by_id) VALUES ('2026-10-27', 'coaching', 'PT', '現金', 43210, 1), ('2026-10-02', 'coaching', 'PT', '匯款', 1000, 1)");
  for (const [who, sees] of [['owner', true], ['boss', true], ['desk', false], ['nick', false]]) {
    const { status, text } = await (await as(who))('GET', '/admin/');
    assert.equal(status, 200);
    assert.match(text, /今日約課（堂）/);
    for (const label of ['今日營收', '今日現金收款', '本月營收']) assert.equal(text.includes(label), sees, `${who} ${label}`);
    assert.equal(text.includes('44,210'), sees, `${who} 本月合計`);
  }
  // 櫃台自己登記的收款還是看得到（今日工作台）
  assert.match((await (await as('desk'))('GET', '/admin/')).text, /今日收款（共 1 筆/);
});
