// 場租教練的約課頁：名額、只看得到自己的、皮拉提斯照機器算、取消規則、選單按鈕。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';
import { richMenuConfig } from '../src/richmenu.config.js';

function setup(ctx) {
  setClock(() => Date.parse('2026-10-27T04:00:00Z')); // 台北 10/27 12:00
  ctx.after(() => setClock(null));
  const binding = createSqliteBinding();
  const sql = binding.sqlite;
  sql.exec(migrationsSql());
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'nick'), ('U2', '甲', 'student', 'stu'), ('U3', '乙', 'student', NULL), ('U4', '丙', 'student', NULL)`);
  sql.exec("INSERT INTO venue_rental_coaches (name, line_user_id, is_active) VALUES ('ELSA', 'elsa', 1), ('GUY', 'guy', 1), ('OLD', 'old', 0)");
  // 1：ELSA 1對1；2：ELSA 1對2；3：GUY 1對1；4：NICK 店內 1對2；5：ELSA 10/28 到期；6：ELSA 用完
  sql.exec(`INSERT INTO contracts (contract_no, coach_id, venue_coach_id, course_type, purchase_date, unit_price, total_sessions, used_sessions, expiry_date) VALUES
    ('V1', NULL, 1, 'pilates', '2026-10-01', 900, 1, 0, NULL), ('V2', NULL, 1, 'pilates', '2026-10-02', 900, 10, 0, NULL), ('V3', NULL, 2, 'pilates', '2026-10-03', 900, 10, 0, NULL),
    ('N1', 1, NULL, 'pilates', '2026-10-04', 900, 10, 0, NULL), ('V5', NULL, 1, 'pilates', '2026-09-01', 900, 10, 0, '2026-10-28'), ('V6', NULL, 1, 'pilates', '2026-08-01', 900, 5, 5, NULL)`);
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 2), (2, 2), (2, 3), (3, 4), (4, 3), (4, 4), (5, 2), (6, 2)');
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const as = (id) => async (method, path, json) => {
    const res = await app.fetch(new Request(`http://ultra.test/api/liff${path}`, { method, headers: { 'X-Dev-Line-User-Id': id, 'content-type': 'application/json' }, body: json && JSON.stringify(json) }), env);
    return { status: res.status, data: await res.json() };
  };
  return { sql, as };
}
const D = '2026-10-29';
const gym = (over) => ({ customer_name: '林先生', slot_date: D, slot_start_time: '10:00', ...over });
const pil = (contract_id, over) => ({ contract_id, slot_date: D, slot_start_time: '10:00', ...over });
const slot = async (call, area, time = '10:00', date = D) => (await call('GET', `/venue-bookings/slots?date=${date}&area=${area}`)).data.slots.find((s) => s.time === time);

test('獨立入口：店內教練、學員、停用的場租教練都不能用', async (ctx) => {
  const { as } = setup(ctx);
  for (const id of ['nick', 'stu', 'old', 'nobody']) {
    for (const [m, p, b] of [['GET', `/venue-bookings/slots?date=${D}`], ['GET', '/venue-bookings/mine'], ['GET', '/venue-bookings/contracts'], ['POST', '/venue-bookings', gym()], ['POST', '/venue-bookings/pilates', pil(1)], ['POST', '/venue-bookings/strength/1/cancel']]) {
      assert.equal((await as(id)(m, p, b)).status, 403, `${id} ${m} ${p}`);
    }
  }
});

test('重訓區：每時段 3 組，滿了就不能約；名額看得到、別人的客人看不到', async (ctx) => {
  const { as } = setup(ctx);
  const elsa = as('elsa'); const guy = as('guy');
  assert.equal((await elsa('POST', '/venue-bookings', gym({ party_size: 2 }))).status, 200);
  assert.equal((await guy('POST', '/venue-bookings', gym({ customer_name: '秘密客人' }))).status, 200);
  assert.deepEqual(await slot(elsa, 'strength'), { time: '10:00', used: 2, left: 1, mine: 1 });
  assert.equal((await elsa('POST', '/venue-bookings', gym())).status, 200);
  const full = await elsa('POST', '/venue-bookings', gym());
  assert.equal(full.status, 400);
  assert.match(full.data.detail, /已滿/);
  const mine = (await elsa('GET', '/venue-bookings/mine')).data;
  assert.equal(mine.length, 2);
  assert.doesNotMatch(JSON.stringify(mine), /秘密客人/);
});

test('時段規則：只列 08:00～21:00 還沒開始的整點，姓名必填', async (ctx) => {
  const { as } = setup(ctx);
  const elsa = as('elsa');
  const times = (await elsa('GET', '/venue-bookings/slots?date=2026-10-27')).data.slots.map((s) => s.time);
  assert.deepEqual([times[0], times.at(-1)], ['13:00', '21:00']);
  assert.deepEqual((await elsa('GET', '/venue-bookings/slots?date=2026-10-26')).data.slots, []);
  for (const bad of [{ slot_start_time: '07:00' }, { slot_start_time: '10:30' }, { slot_start_time: '22:00' }, { slot_date: '2026-10-27', slot_start_time: '12:00' }, { slot_date: '2027-06-01' }, { customer_name: '  ' }, { party_size: 3 }, { area: 'pilates' }]) {
    assert.equal((await elsa('POST', '/venue-bookings', gym(bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await elsa('GET', `/venue-bookings/slots?date=${D}&area=x`)).status, 400);
});

test('皮拉提斯：每時段 4 台跟店內課共用，1對2 佔 2 台', async (ctx) => {
  const { sql, as } = setup(ctx);
  const elsa = as('elsa'); const guy = as('guy');
  sql.exec(`INSERT INTO bookings (coach_id, contract_id, slot_date, slot_start_time, area) VALUES (1, 4, '${D}', '10:00:00', 'pilates')`);
  sql.exec(`INSERT INTO trial_bookings (coach_id, area, slot_date, slot_start_time, customer_name, fee) VALUES (1, 'pilates', '${D}', '10:00:00', '體驗', 900)`);
  assert.deepEqual(await slot(elsa, 'pilates'), { time: '10:00', used: 3, left: 1, mine: 0 });
  assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(2))).status, 400); // 1對2 要 2 台，只剩 1 台
  assert.equal((await guy('POST', '/venue-bookings/pilates', pil(3))).status, 200);
  assert.equal((await slot(elsa, 'pilates')).left, 0);
  assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(2, { slot_start_time: '11:00' }))).status, 200);
  assert.deepEqual(await slot(elsa, 'pilates', '11:00'), { time: '11:00', used: 2, left: 2, mine: 1 });
  assert.equal((await slot(elsa, 'strength')).used, 0); // 兩種場地的名額分開算
});

test('皮拉提斯只能用自己學生、上課日還有效的票券；超過剩餘張數先問一次', async (ctx) => {
  const { as } = setup(ctx);
  const elsa = as('elsa');
  assert.deepEqual((await elsa('GET', '/venue-bookings/contracts')).data.map((c) => [c.contract_no, c.units]), [['V2', 2], ['V1', 1], ['V5', 1]]);
  for (const id of [3, 4, 5, 6, 999]) assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(id))).status, 400, `合約 ${id}`);
  assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(5, { slot_date: '2026-10-28' }))).status, 200);
  assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(1))).status, 200);
  const over = await elsa('POST', '/venue-bookings/pilates', pil(1, { slot_start_time: '11:00' }));
  assert.equal(over.status, 409);
  assert.equal(over.data.detail.confirm, 'allow_over');
  assert.equal((await elsa('POST', '/venue-bookings/pilates', pil(1, { slot_start_time: '11:00', allow_over: true }))).status, 200);
});

test('我的預約：兩種場地照時間排；只能取消自己的、還沒開始的，取消後名額放出來', async (ctx) => {
  const { sql, as } = setup(ctx);
  const elsa = as('elsa'); const guy = as('guy');
  const g = (await elsa('POST', '/venue-bookings', gym({ slot_start_time: '15:00' }))).data;
  const p = (await elsa('POST', '/venue-bookings/pilates', pil(2))).data;
  sql.exec("INSERT INTO venue_bookings (venue_coach_id, customer_name, slot_date, slot_start_time, area, slot_number) VALUES (1, '早上', '2026-10-27', '09:00:00', 'strength', 1)");
  const mine = (await elsa('GET', '/venue-bookings/mine')).data;
  assert.deepEqual(mine.map((b) => [b.area, b.customer_names.join(), b.party_size, b.can_cancel]), [['strength', '早上', 1, false], ['pilates', '甲,乙', 2, true], ['strength', '林先生', 1, true]]);
  assert.equal((await guy('POST', `/venue-bookings/strength/${g.id}/cancel`)).status, 404);
  assert.equal((await guy('POST', `/venue-bookings/pilates/${p.id}/cancel`)).status, 404);
  assert.equal((await elsa('POST', `/venue-bookings/strength/${mine[0].id}/cancel`)).status, 400);
  assert.equal((await elsa('POST', `/venue-bookings/strength/${g.id}/cancel`)).status, 200);
  assert.equal((await elsa('POST', `/venue-bookings/strength/${g.id}/cancel`)).status, 404);
  assert.equal((await elsa('POST', `/venue-bookings/pilates/${p.id}/cancel`)).status, 200);
  assert.equal((await slot(elsa, 'strength', '15:00')).left, 3);
  assert.equal((await slot(elsa, 'pilates')).left, 4);
});

test('場租教練版選單：兩格都接到場租教練自己的頁面，而且頁面存在', () => {
  const { layout, areas } = richMenuConfig.defaults.venue_coach;
  assert.equal(layout, 'compact_2');
  assert.deepEqual(areas.map((a) => a.preset), ['liff_venue_booking', 'liff_venue_my_bookings']);
  for (const a of areas) {
    const page = richMenuConfig.presets.find((x) => x.key === a.preset).uri.split('/').at(-2);
    assert.ok(existsSync(join(import.meta.dirname, '..', '..', 'liff', page, 'index.html')), page);
  }
});
