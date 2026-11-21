// 圖文選單管理（可選功能 richmenu）的自動測試：LINE API 用假的 fetch 取代，記錄每一次呼叫。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { wrap } from '../src/lib/db.js';
import { liveMenuId, menuIdForPerson } from '../src/modules/richmenu/service.js';
import { releaseMenu } from '../src/services/people.js';
import { imageInfo, layoutAreas, LAYOUTS } from '../src/modules/richmenu/layouts.js';

const LEGACY_HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW';

// 只有檔頭的假 PNG：模組只讀寬高，不解碼圖片
function fakePng(width, height, extra = 100) {
  const b = new Uint8Array(33 + extra);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width); dv.setUint32(20, height);
  return Buffer.from(b).toString('base64');
}
const GOOD = () => fakePng(2500, 1686);

function setup({ features = 'richmenu', token = 'tok' } = {}) {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true', FEATURES: features, LINE_CHANNEL_ACCESS_TOKEN: token };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${LEGACY_HASH}', 'super_admin'), ('desk', '${LEGACY_HASH}', 'front_desk')`);
  sql.exec("INSERT INTO members (member_no, name, role, line_user_id) VALUES ('C1', 'NICK', 'coach', 'U-coach')");
  sql.exec("INSERT INTO venue_rental_coaches (name, line_user_id) VALUES ('場租甲', 'U-venue')");
  let cookie = '';
  const call = async (method, path, { json } = {}) => {
    const h = cookie ? { cookie } : {};
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: h, body, redirect: 'manual' }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/i.test(set) ? '' : set.split(';')[0];
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, data, location: res.headers.get('location') };
  };
  const login = async (u = 'owner') => {
    const form = new URLSearchParams({ username: u, password: 'legacy-pass-1' }).toString();
    const res = await app.fetch(new Request('http://ultra.test/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, redirect: 'manual' }), env);
    cookie = res.headers.get('set-cookie').split(';')[0];
  };
  return { env, sql, call, login, db: wrap(binding) };
}

// 假的 LINE：記錄呼叫；failOn 可以指定某個路徑回 500
function fakeLine({ failOn, start = 0 } = {}) {
  const calls = [];
  let n = start;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('line.me')) return real(url, init);
    const path = u.replace(/^https:\/\/api(-data)?\.line\.me\/v2\/bot/, '');
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method, path, body, type: init.headers?.['content-type'] });
    if (failOn && path.includes(failOn)) return new Response('boom', { status: 500 });
    if (init.method === 'POST' && path === '/richmenu') return new Response(JSON.stringify({ richMenuId: `menu-${++n}` }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const fillAll = (areas) => areas.map((a) => (a.kind === 'tel' ? { ...a, number: '0212345678' } : a.kind === 'uri' && !a.uri ? { ...a, uri: 'https://example.com/x' } : a));

async function draftFor(call, identity, over = {}) {
  const cur = (await call('GET', `/admin/richmenu/api/${identity}`)).data;
  return call('POST', `/admin/richmenu/api/${identity}/draft`, { json: { name: cur.name, chatBarText: cur.chatBarText, layout: cur.layout, areas: fillAll(cur.areas), imageData: cur.layout.startsWith('compact') ? fakePng(2500, 843) : GOOD(), ...over } });
}

test('版型：每一種版型的格子剛好鋪滿整張圖，沒有縫隙也不重疊', () => {
  for (const key of Object.keys(LAYOUTS)) {
    const cells = layoutAreas(key);
    const { width, height } = key.startsWith('compact') ? { width: 2500, height: 843 } : { width: 2500, height: 1686 };
    const total = cells.reduce((s, c) => s + c.bounds.width * c.bounds.height, 0);
    assert.equal(total, width * height, key);
    for (const c of cells) assert.ok(c.bounds.x + c.bounds.width <= width && c.bounds.y + c.bounds.height <= height, key);
  }
});

test('圖片檔頭：讀得出 PNG 寬高；不是圖片就回 null', () => {
  assert.deepEqual(imageInfo(Buffer.from(GOOD(), 'base64')), { type: 'image/png', width: 2500, height: 1686 });
  assert.equal(imageInfo(new Uint8Array(50)), null);
});

test('功能沒開：選單管理的網址一律 404，側欄也沒有入口', async () => {
  const { call, login } = setup({ features: '' });
  await login();
  assert.equal((await call('GET', '/admin/richmenu/page')).status, 404);
  assert.equal((await call('GET', '/admin/richmenu/api/student')).status, 404);
  const home = await call('GET', '/admin/');
  assert.equal(home.status, 200);
  assert.ok(!home.text.includes('/admin/richmenu/page'));
});

test('功能有開：要登入、櫃檯沒權限、店長以上看得到頁面與側欄入口', async () => {
  const { call, login } = setup();
  assert.equal((await call('GET', '/admin/richmenu/page')).status, 303);
  await login('desk');
  assert.equal((await call('GET', '/admin/richmenu/page')).status, 403);
  await login('owner');
  const page = await call('GET', '/admin/richmenu/page');
  assert.equal(page.status, 200);
  for (const label of ['通用版', '學員版', '會籍學員版', '教練版', '場租教練版', '場租學員版']) assert.ok(page.text.includes(label), label);
  assert.ok((await call('GET', '/admin/')).text.includes('/admin/richmenu/page'));
});

test('第一次開編輯：帶入預設內容；學員版 3 格（會員卡、我的課程、InBody；學員不能自己約課）、教練版上 1 下 3', async () => {
  const { call, login } = setup();
  await login();
  const student = (await call('GET', '/admin/richmenu/api/student')).data;
  assert.equal(student.source, 'default');
  assert.equal(student.layout, 'large_1_2');
  assert.deepEqual(student.areas.map((a) => a.preset), ['liff_card', 'liff_my_courses', 'liff_inbody']);
  assert.equal(student.areas[0].preset, 'liff_card');
  assert.equal(student.areas[1].preset, 'liff_my_courses');
  const coach = (await call('GET', '/admin/richmenu/api/coach')).data;
  assert.equal(coach.layout, 'large_1_3');
  assert.deepEqual(coach.areas.map((a) => a.preset), ['liff_checkin', 'liff_my_bookings', 'liff_schedule', 'liff_booking']);
});

test('儲存草稿：圖片尺寸不對、太大、不是圖片都會被擋並說明原因', async () => {
  const { call, login } = setup();
  await login();
  const wrongSize = await draftFor(call, 'student', { imageData: fakePng(1200, 810) });
  assert.equal(wrongSize.status, 400);
  assert.match(wrongSize.data.detail, /2500×1686/);
  const big = await draftFor(call, 'student', { imageData: fakePng(2500, 1686, 1_100_000) });
  assert.equal(big.status, 400);
  assert.match(big.data.detail, /1MB/);
  const notImg = await draftFor(call, 'student', { imageData: Buffer.from('hello world, not an image at all').toString('base64') });
  assert.match(notImg.data.detail, /JPG 或 PNG/);
  const ok = await draftFor(call, 'student');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.source, 'draft');
  assert.ok(ok.data.hasImage);
});

test('發布前檢查：有格子的內容沒填就不能發布，且完全不會打到 LINE', async () => {
  const { call, login } = setup();
  await login();
  const line = fakeLine();
  try {
    const cur = (await call('GET', '/admin/richmenu/api/coach')).data;
    const areas = [cur.areas[0], { kind: 'tel', number: '' }];
    await call('POST', '/admin/richmenu/api/coach/draft', { json: { name: cur.name, chatBarText: cur.chatBarText, layout: cur.layout, areas, imageData: GOOD() } });
    const res = await call('POST', '/admin/richmenu/api/coach/publish');
    assert.equal(res.status, 400);
    assert.match(res.data.detail, /第 2 格/);
    assert.equal(line.calls.length, 0);
  } finally { line.restore(); }
});

test('發布：建立選單→上傳圖片→把該身分的人換成新選單；只動這個身分的人', async () => {
  const { call, login, db } = setup();
  await login();
  const line = fakeLine();
  try {
    assert.equal((await draftFor(call, 'coach')).status, 200);
    const res = await call('POST', '/admin/richmenu/api/coach/publish');
    assert.equal(res.status, 200);
    const [create, upload, link] = line.calls;
    assert.equal(create.path, '/richmenu');
    assert.deepEqual(create.body.size, { width: 2500, height: 1686 });
    assert.equal(create.body.areas.length, 4);
    assert.deepEqual(create.body.areas[0].bounds, { x: 0, y: 0, width: 2500, height: 843 });
    assert.equal(create.body.areas[0].action.uri, 'https://liff.line.me/2007905512-Vv8dar8X/checkin/');
    assert.equal(create.body.areas[1].action.uri, 'https://liff.line.me/2007905512-Vv8dar8X/my-bookings/');
    assert.equal(upload.path, '/richmenu/menu-1/content');
    assert.equal(upload.type, 'image/png');
    assert.equal(link.path, '/richmenu/bulk/link');
    assert.deepEqual(link.body, { richMenuId: 'menu-1', userIds: ['U-coach'] });
    assert.equal(await liveMenuId(db, 'coach'), 'menu-1');
    assert.equal(res.data.source, 'live');
  } finally { line.restore(); }
});

test('通用版發布＝設為預設選單；場租教練版只換場租教練', async () => {
  const { call, login } = setup();
  await login();
  const line = fakeLine();
  try {
    await draftFor(call, 'default');
    await call('POST', '/admin/richmenu/api/default/publish');
    assert.equal(line.calls.at(-1).path, '/user/all/richmenu/menu-1');
    await draftFor(call, 'venue_coach');
    await call('POST', '/admin/richmenu/api/venue_coach/publish');
    assert.deepEqual(line.calls.at(-1).body.userIds, ['U-venue']);
  } finally { line.restore(); }
});

test('再次發布：舊選單變成舊版並從 LINE 刪除；還原上一版會換回舊內容', async () => {
  const { call, login, db } = setup();
  await login();
  const line = fakeLine();
  try {
    await draftFor(call, 'coach', { name: '第一版' });
    await call('POST', '/admin/richmenu/api/coach/publish');
    await draftFor(call, 'coach', { name: '第二版' });
    await call('POST', '/admin/richmenu/api/coach/publish');
    assert.ok(line.calls.some((c) => c.method === 'DELETE' && c.path === '/richmenu/menu-1'));
    assert.equal(await liveMenuId(db, 'coach'), 'menu-2');
    assert.equal((await db.first("SELECT count(*) AS n FROM richmenu_menus WHERE identity = 'coach' AND status = 'archived'")).n, 1);

    const back = await call('POST', '/admin/richmenu/api/coach/restore');
    assert.equal(back.status, 200);
    assert.equal(back.data.name, '第一版');
    assert.equal(await liveMenuId(db, 'coach'), 'menu-3');
    assert.equal((await db.first("SELECT name FROM richmenu_menus WHERE identity = 'coach' AND status = 'archived'")).name, '第二版');
    assert.equal((await call('POST', '/admin/richmenu/api/default/restore')).status, 400);
  } finally { line.restore(); }
});

test('LINE 出錯：新選單被刪掉、舊的已發布版本完全不變、草稿還在', async () => {
  const { call, login, db } = setup();
  await login();
  let line = fakeLine();
  try {
    await draftFor(call, 'coach');
    await call('POST', '/admin/richmenu/api/coach/publish');
  } finally { line.restore(); }

  line = fakeLine({ failOn: '/richmenu/bulk/link', start: 1 });
  try {
    await draftFor(call, 'coach', { name: '會失敗的版本' });
    const res = await call('POST', '/admin/richmenu/api/coach/publish');
    assert.equal(res.status, 502);
    assert.match(res.data.detail, /套用到使用者/);
    assert.ok(line.calls.some((c) => c.method === 'DELETE' && c.path === '/richmenu/menu-2'), '新建的選單要清掉');
    assert.ok(!line.calls.some((c) => c.method === 'DELETE' && c.path === '/richmenu/menu-1'), '舊選單不能刪');
    assert.equal(await liveMenuId(db, 'coach'), 'menu-1');
    assert.equal((await db.first("SELECT name FROM richmenu_menus WHERE identity = 'coach' AND status = 'draft'")).name, '會失敗的版本');
  } finally { line.restore(); }
});

test('沒設定 LINE 金鑰：不能發布，並明說原因', async () => {
  const { call, login } = setup({ token: '' });
  await login();
  await draftFor(call, 'student');
  const res = await call('POST', '/admin/richmenu/api/student/publish');
  assert.equal(res.status, 400);
  assert.match(res.data.detail, /LINE_CHANNEL_ACCESS_TOKEN/);
});

test('捨棄草稿：回到已發布的內容，已發布的不受影響', async () => {
  const { call, login } = setup();
  await login();
  await draftFor(call, 'student');
  const res = await call('POST', '/admin/richmenu/api/student/discard');
  assert.equal(res.data.source, 'default');
});

const newIdentity = async (call, label = 'VIP 客戶') => (await call('POST', '/admin/richmenu/identities', { json: { label, hint: '' } })).data.find((i) => i.label === label);

test('身分管理：老闆可以新增、改名、刪除自訂身分；內建身分只能改名；同名會被擋', async () => {
  const { call, login } = setup();
  await login();
  const list = (await call('GET', '/admin/richmenu/people?q=')).status; // 先觸發內建身分寫入
  assert.equal(list, 200);
  const vip = await newIdentity(call);
  assert.ok(vip && vip.isSystem === false && vip.key.startsWith('c'));
  assert.equal((await call('POST', '/admin/richmenu/identities', { json: { label: 'VIP 客戶' } })).status, 400);
  assert.equal((await call('POST', '/admin/richmenu/identities', { json: { label: '' } })).status, 400);
  const renamed = await call('POST', `/admin/richmenu/identities/${vip.key}`, { json: { label: '貴賓', hint: '常客' } });
  assert.ok(renamed.data.some((i) => i.key === vip.key && i.label === '貴賓'));
  const sys = await call('POST', '/admin/richmenu/identities/coach', { json: { label: '員工教練', hint: '' } });
  assert.ok(sys.data.some((i) => i.key === 'coach' && i.label === '員工教練' && i.isSystem));
  assert.equal((await call('POST', '/admin/richmenu/identities/coach/delete')).status, 400);
  const page = await call('GET', '/admin/richmenu/page');
  assert.ok(page.text.includes('貴賓') && page.text.includes('員工教練'));
  const gone = await call('POST', `/admin/richmenu/identities/${vip.key}/delete`);
  assert.equal(gone.status, 200);
  assert.ok(!gone.data.some((i) => i.key === vip.key));
});

test('自訂身分也能設計選單、發布；指定個人身分後立刻換選單，其他身分發布時不會再把他換回去', async () => {
  const { call, login, db } = setup();
  await login();
  const line = fakeLine();
  try {
    const vip = await newIdentity(call);
    assert.equal((await draftFor(call, vip.key)).status, 200);
    assert.equal((await call('POST', `/admin/richmenu/api/${vip.key}/publish`)).status, 200);
    const vipMenu = await liveMenuId(db, vip.key);

    // 先發布教練版，U-coach 換成教練版
    await draftFor(call, 'coach');
    await call('POST', '/admin/richmenu/api/coach/publish');
    const coachMenu = await liveMenuId(db, 'coach');
    assert.deepEqual(line.calls.at(-1).body, { richMenuId: coachMenu, userIds: ['U-coach'] });

    // 老闆把 U-coach 指定成 VIP：立刻換成 VIP 的選單
    const people = (await call('GET', '/admin/richmenu/people?q=NICK')).data;
    assert.equal(people[0].lineUserId, 'U-coach');
    assert.equal(people[0].ruleIdentity, 'coach');
    const set = await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-coach', identity: vip.key } });
    assert.equal(set.status, 200);
    assert.equal(line.calls.at(-1).path, `/user/U-coach/richmenu/${vipMenu}`);
    assert.equal((await call('GET', '/admin/richmenu/people?q=NICK')).data[0].overrideIdentity, vip.key);
    assert.deepEqual(await menuIdForPerson(db, 'U-coach', 'coach'), { id: vipMenu, overridden: true });

    // 再發布教練版：U-coach 已被指定走了，不會被換回教練版
    await draftFor(call, 'coach', { name: '教練版 v2' });
    const before = line.calls.length;
    await call('POST', '/admin/richmenu/api/coach/publish');
    assert.ok(!line.calls.slice(before).some((c) => c.body?.userIds?.includes('U-coach')));

    // 再發布 VIP：U-coach 在名單裡
    await draftFor(call, vip.key, { name: 'VIP v2' });
    await call('POST', `/admin/richmenu/api/${vip.key}/publish`);
    assert.deepEqual(line.calls.filter((c) => c.path === '/richmenu/bulk/link').at(-1).body.userIds, ['U-coach']);

    // 有人被指定時不能刪這個身分
    const blocked = await call('POST', `/admin/richmenu/identities/${vip.key}/delete`);
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.detail, /1 個人/);

    // 改回「依自動判斷」：換回教練版
    const back = await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-coach', identity: '' } });
    assert.equal(back.data.effective, 'coach');
    assert.equal(line.calls.at(-1).path, `/user/U-coach/richmenu/${await liveMenuId(db, 'coach')}`);
    assert.equal((await db.first('SELECT count(*) AS n FROM richmenu_overrides')).n, 0);
  } finally { line.restore(); }
});

test('指定成「通用版」＝拿掉個別選單；找不到的人與不存在的身分都會被擋；LINE 失敗時不寫入', async () => {
  const { call, login, db, env } = setup();
  await login();
  let line = fakeLine();
  try {
    await call('GET', '/admin/richmenu/people?q=');
    await draftFor(call, 'default'); await call('POST', '/admin/richmenu/api/default/publish');
    await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-coach', identity: 'default' } });
    assert.deepEqual([line.calls.at(-1).method, line.calls.at(-1).path], ['DELETE', '/user/U-coach/richmenu']);
    assert.equal((await db.first('SELECT identity FROM richmenu_overrides')).identity, 'default');
    assert.equal((await menuIdForPerson(db, 'U-coach', 'coach')).id, null);
    assert.equal((await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-nobody', identity: 'default' } })).status, 404);
    assert.equal((await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-coach', identity: 'nope' } })).status, 404);
  } finally { line.restore(); }

  line = fakeLine({ failOn: '/user/U-venue/richmenu' });
  try {
    const res = await call('POST', '/admin/richmenu/people/override', { json: { lineUserId: 'U-venue', identity: 'default' } });
    assert.equal(res.status, 502);
    assert.equal((await db.first("SELECT count(*) AS n FROM richmenu_overrides WHERE line_user_id = 'U-venue'")).n, 0);
  } finally { line.restore(); }

  // 解除綁定（releaseMenu）：手動指定一併清掉
  line = fakeLine();
  try {
    await releaseMenu(db, env, 'U-coach');
    assert.equal((await db.first('SELECT count(*) AS n FROM richmenu_overrides')).n, 0);
  } finally { line.restore(); }
});
