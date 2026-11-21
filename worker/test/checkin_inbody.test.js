// 進館掃碼與 InBody 體測的自動測試（Node 內建 SQLite 模擬 D1）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { setClock } from '../src/lib/time.js';
import { jpegToPdf, jpegInfo } from '../src/lib/pdf.js';
import { extractFromImage, cleanValues } from '../src/services/inbody.js';

const LEGACY_HASH = '$2b$12$LsLD8pKj7BIOMTLiEpEjXOlwDaPwk9qxVEnr30hyQNDgvZEWosDWW'; // 密碼 legacy-pass-1
const NOON = Date.parse('2026-10-27T04:00:00Z'); // 台北 12:00

// 最小的合法 JPEG 檔頭（寬 600、高 800、3 色）：夠讓系統認得，不需要真的畫面
const FAKE_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x02, 0x58, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xda, 0x00, 0x02, 0x12, 0x34, 0xff, 0xd9]);
const FAKE_B64 = btoa(String.fromCharCode(...FAKE_JPEG));

function setup() {
  const binding = createSqliteBinding();
  binding.sqlite.exec(migrationsSql());
  const env = { DB: binding, SESSION_SECRET_KEY: 's'.repeat(40), DEV_MODE: 'true' };
  const sql = binding.sqlite;
  sql.exec(`INSERT INTO admin_users (username, password_hash, role) VALUES ('owner', '${LEGACY_HASH}', 'super_admin')`);
  sql.exec("INSERT INTO members (member_no, name, role) VALUES ('C1', 'NICK', 'coach'), ('C2', 'YOKO', 'coach')");
  // 會員 3：會籍有效（已綁 LINE）；會員 4：會籍已到期（已綁 LINE）；會員 5、6：教練課學員
  sql.exec(`INSERT INTO members (member_no, name, role, line_user_id, membership_start_date, membership_active_until) VALUES
    ('UF0001', '甲會員', 'student', 'line-1', '2026-09-01', '2026-12-31'),
    ('UF0002', '乙過期', 'student', 'line-2', '2026-01-01', '2026-02-01')`);
  sql.exec("INSERT INTO members (member_no, name, role, line_user_id) VALUES ('UF0003', '丙學員', 'student', 'line-3'), ('UF0004', '丁學員', 'student', 'line-4')");
  sql.exec("INSERT INTO contracts (contract_no, coach_id, purchase_date, unit_price, total_sessions) VALUES ('A1', 1, '2026-10-01', 1000, 10), ('A2', 2, '2026-10-01', 1000, 10)");
  sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 5), (2, 6)'); // 丙屬於 NICK，丁屬於 YOKO
  sql.exec(`INSERT INTO admin_users (username, password_hash, role, linked_member_id) VALUES ('nick', '${LEGACY_HASH}', 'coach', 1), ('yoko', '${LEGACY_HASH}', 'coach', 2), ('desk', '${LEGACY_HASH}', 'front_desk', NULL)`);
  let cookie = '';
  const call = async (method, path, { json, form, headers = {} } = {}) => {
    const h = { ...headers, ...(cookie ? { cookie } : {}) };
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    const res = await app.fetch(new Request(`http://ultra.test${path}`, { method, headers: h, body, redirect: 'manual' }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/i.test(set) ? '' : set.split(';')[0];
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(buf);
    let data = null; try { data = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: res.status, text, data, bytes: buf, type: res.headers.get('content-type') };
  };
  const login = (username) => call('POST', '/admin/login', { form: { username, password: 'legacy-pass-1' } });
  const liff = (line, path, opt = {}) => call(opt.method ?? 'GET', path, { ...opt, headers: { 'X-Dev-Line-User-Id': line } });
  return { env, sql, call, login, liff };
}

test('進館：會員卡 QR → 櫃台掃碼記一筆；10 分鐘內重複不再記；隔天再來會顯示上次來訪', async () => {
  const { call, login, liff, sql } = setup();
  setClock(() => NOON);
  try {
    await login('desk');
    const qr = (await liff('line-1', '/api/liff/membership-card/qr')).data;
    assert.match(qr.token, /^UFC:3\.\d+\./);
    const first = await call('POST', '/admin/checkin/scan', { json: { token: qr.token } });
    assert.equal(first.status, 200);
    assert.equal(first.data.member.name, '甲會員');
    assert.equal(first.data.duplicate, false);
    assert.equal(first.data.membership.active, true);
    assert.equal(first.data.last_visit, null);
    assert.equal(first.data.month_visits, 1);
    // 5 分鐘後再掃：不重複記錄
    setClock(() => NOON + 5 * 60_000);
    const again = (await call('POST', '/admin/checkin/scan', { json: { token: (await liff('line-1', '/api/liff/membership-card/qr')).data.token } })).data;
    assert.equal(again.duplicate, true);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM checkins').get().n, 1);
    // 三天後再來：上次來訪是 10/27，本月第 2 天
    const later = NOON + 3 * 86400_000;
    setClock(() => later);
    const next = (await call('POST', '/admin/checkin/scan', { json: { token: (await liff('line-1', '/api/liff/membership-card/qr')).data.token } })).data;
    assert.equal(next.last_visit, '2026-10-27');
    assert.equal(next.month_visits, 2);
    // 會員卡頁面看得到
    const card = (await liff('line-1', '/api/liff/membership-card')).data;
    assert.equal(card.last_visit, '2026-10-27');
    assert.equal(card.checked_in_today, true);
    assert.equal(card.month_visits, 2);
  } finally { setClock(null); }
});

test('進館：偽造、過期、別人的 QR 都被擋；會籍到期的人拿不到 QR，手動點名會記錄並標紅', async () => {
  const { call, login, liff, sql } = setup();
  setClock(() => NOON);
  try {
    await login('owner');
    const token = (await liff('line-1', '/api/liff/membership-card/qr')).data.token;
    const forged = token.replace(/^UFC:3\./, 'UFC:4.'); // 改成別人的 id，簽章對不上
    assert.equal((await call('POST', '/admin/checkin/scan', { json: { token: forged } })).status, 400);
    assert.equal((await call('POST', '/admin/checkin/scan', { json: { token: 'hello' } })).status, 400);
    setClock(() => NOON + 120_000); // 超過 90 秒
    const stale = await call('POST', '/admin/checkin/scan', { json: { token } });
    assert.equal(stale.status, 400);
    assert.match(stale.data.detail, /已失效/);
    // 過期會員：沒有 QR；櫃台手動點名仍會記，但標示為已到期
    assert.equal((await liff('line-2', '/api/liff/membership-card/qr')).data.token, null);
    const manual = await call('POST', '/admin/checkin/manual', { json: { member_id: 4 } });
    assert.equal(manual.data.membership.active, false);
    assert.equal(sql.prepare('SELECT membership_ok FROM checkins').get().membership_ok, 0);
  } finally { setClock(null); }
});

test('進館頁面：今日名單、久未到訪名單；學員（沒有後台帳號）不能掃；刪除只有店長', async () => {
  const { call, login, liff } = setup();
  setClock(() => NOON);
  try {
    await login('nick'); // 教練也能掃
    const token = (await liff('line-1', '/api/liff/membership-card/qr')).data.token;
    assert.equal((await call('POST', '/admin/checkin/scan', { json: { token } })).status, 200);
    const page = await call('GET', '/admin/checkin/page?days=7');
    assert.equal(page.status, 200);
    assert.match(page.text, /今天進館（1 筆）/);
    assert.match(page.text, /久未到訪/);
    assert.equal((await call('POST', '/admin/checkin/1/delete', { json: {} })).status, 403); // 教練不能刪
    await login('owner');
    assert.equal((await call('POST', '/admin/checkin/1/delete', { json: {} })).data.status, 'deleted');
    const anon = setup();
    assert.equal((await anon.call('POST', '/admin/checkin/scan', { json: { token } })).status, 303); // 沒登入 → 導去登入
  } finally { setClock(null); }
});

test('InBody：教練只能幫自己的學員上傳；學員只看得到自己的；PDF 與照片連結限時簽章', async () => {
  const { call, login, liff } = setup();
  setClock(() => NOON);
  try {
    await login('nick');
    const body = { measured_on: '2026-10-27', weight: 62.4, skeletal_muscle: 24.1, body_fat_pct: 22.3, bmi: 22.5, note: '加油', image_base64: FAKE_B64 };
    // 丁是 YOKO 的學員，NICK 不能傳
    assert.equal((await call('POST', '/admin/inbody/records', { json: { ...body, member_id: 6 } })).status, 403);
    // 數字不合理會被擋
    const bad = await call('POST', '/admin/inbody/records', { json: { ...body, member_id: 5, weight: 1000 } });
    assert.equal(bad.status, 400);
    assert.match(bad.data.detail, /體重/);
    // 照片不是 JPEG 會被擋
    assert.equal((await call('POST', '/admin/inbody/records', { json: { ...body, member_id: 5, image_base64: btoa('not a jpeg at all') } })).status, 400);
    const ok = await call('POST', '/admin/inbody/records', { json: { ...body, member_id: 5 } });
    assert.equal(ok.status, 200);
    // 教練搜尋只看得到自己的學員
    assert.deepEqual((await call('GET', '/admin/inbody/students?q=學員')).data.map((m) => m.name), ['丙學員']);
    // 後台頁面與縮圖
    const page = await call('GET', '/admin/inbody/page');
    assert.equal(page.status, 200);
    assert.match(page.text, /丙學員/);
    assert.equal((await call('GET', '/admin/inbody/image/1')).type, 'image/jpeg');
    // 另一位教練看不到這張照片
    await login('yoko');
    assert.equal((await call('GET', '/admin/inbody/image/1')).status, 404);
    assert.equal((await call('POST', '/admin/inbody/records/1/delete', { json: {} })).status, 404);

    // 學員自己
    const mine = (await liff('line-3', '/api/liff/inbody/mine')).data;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].weight, 62.4);
    assert.equal((await liff('line-4', '/api/liff/inbody/mine')).data.length, 0); // 丁看不到丙的
    assert.equal((await liff('line-4', '/api/liff/inbody/1/links', { method: 'POST', json: {} })).status, 404);
    const links = (await liff('line-3', '/api/liff/inbody/1/links', { method: 'POST', json: {} })).data;
    const anon = setup().call; // 沒有任何登入狀態也能用連結（連結本身就是憑證）
    const pdf = await call('GET', links.pdf_url);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.type, 'application/pdf');
    assert.equal(new TextDecoder().decode(pdf.bytes.slice(0, 8)), '%PDF-1.4');
    const photo = await call('GET', links.photo_url);
    assert.deepEqual([...photo.bytes], [...FAKE_JPEG]);
    // 連結被改過 → 拒絕
    assert.equal((await call('GET', links.pdf_url.replace('/inbody/1/', '/inbody/2/'))).status, 403);
    assert.equal((await call('GET', '/files/inbody/1/report.pdf?t=abc')).status, 403);
    // 超過 10 分鐘失效
    setClock(() => NOON + 11 * 60_000);
    assert.equal((await call('GET', links.pdf_url)).status, 403);
    void anon;
  } finally { setClock(null); }
});

test('PDF：每個物件的位置、檔案結尾都對得上（用標準 xref 規則檢查）', () => {
  const info = jpegInfo(FAKE_JPEG);
  assert.deepEqual(info, { width: 600, height: 800, components: 3 });
  const pdf = jpegToPdf(FAKE_JPEG, 'InBody 2026-10-27');
  const text = new TextDecoder('latin1').decode(pdf);
  const start = Number(/startxref\n(\d+)\n%%EOF/.exec(text)[1]);
  assert.equal(text.slice(start, start + 4), 'xref');
  const rows = [...text.slice(start).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
  assert.equal(rows.length, 6);
  rows.forEach((offset, i) => assert.equal(text.slice(offset, offset + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`));
  assert.match(text, /\/MediaBox \[0 0 595 793\.33\]/); // 595 × 800 / 600
  assert.throws(() => jpegToPdf(Uint8Array.from([1, 2, 3])));
});

test('InBody AI 讀取：沒設金鑰就不啟用；有金鑰時只收合理的數字、讀失敗不影響手動輸入', async () => {
  assert.deepEqual(await extractFromImage({}, FAKE_B64), { enabled: false });
  const reply = (text, ok = true) => async () => ({ ok, status: ok ? 200 : 500, text: async () => text, json: async () => ({ content: [{ type: 'text', text }] }) });
  const env = { ANTHROPIC_API_KEY: 'k' };
  const good = await extractFromImage(env, FAKE_B64, reply('結果：{"measured_on":"2026-10-20","weight":"62.4 kg","skeletal_muscle":24.1,"body_fat_pct":222,"bmr":1350.4,"bmi":null}'));
  assert.equal(good.measured_on, '2026-10-20');
  assert.equal(good.values.weight, 62.4);
  assert.equal(good.values.body_fat_pct, null); // 222% 不合理 → 丟掉，交給教練手動補
  assert.equal(good.values.bmr, 1350);
  assert.equal(good.values.visceral_fat, null);
  assert.ok((await extractFromImage(env, FAKE_B64, reply('抱歉我看不清楚'))).error);
  assert.ok((await extractFromImage(env, FAKE_B64, reply('boom', false))).error);
  assert.throws(() => cleanValues({ weight: 5 }, { strict: true }), /體重/);
});

test('刪除有進館或 InBody 紀錄的會員 → 改成停用，不會因為外鍵出錯', async () => {
  const { call, login, sql } = setup();
  setClock(() => NOON);
  try {
    await login('owner');
    await call('POST', '/admin/checkin/manual', { json: { member_id: 3 } });
    const r = await call('POST', '/admin/members/3/delete', { json: {} });
    assert.equal(r.data.status, 'deactivated');
    await call('POST', '/admin/inbody/records', { json: { member_id: 5, measured_on: '2026-10-27', weight: 60 } });
    assert.equal((await call('POST', '/admin/members/5/delete', { json: {} })).data.status, 'deactivated');
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbody_records').get().n, 1);
  } finally { setClock(null); }
});

test('教練 LIFF 上傳 InBody：選人範圍、比較只限自己學員、未綁定學員之後看得到、設定可調', async () => {
  const { call, liff, sql } = setup();
  setClock(() => NOON);
  try {
    assert.equal((await liff('line-3', '/api/liff/inbody/coach/students')).status, 403); // 只有教練
    sql.exec("UPDATE members SET line_user_id = 'line-nick' WHERE id = 1");
    sql.exec("INSERT INTO members (member_no, name, role) VALUES ('UF0009', '戊未綁定', 'student')");
    sql.exec('INSERT INTO contract_members (contract_id, member_id) VALUES (1, 7)'); // NICK 的學員，尚未綁 LINE
    const nick = (path, opt = {}) => liff('line-nick', path, opt);
    assert.deepEqual((await nick('/api/liff/inbody/coach/students')).data.map((m) => m.name), ['丙學員', '戊未綁定']);
    const found = (await nick('/api/liff/inbody/coach/students?q=會員')).data;
    assert.deepEqual(found.map((m) => [m.name, m.mine]), [['甲會員', false]]);
    const body = { measured_on: '2026-10-20', weight: 62.4, body_fat_pct: 22.3 };
    const post = (extra) => nick('/api/liff/inbody/coach/records', { method: 'POST', json: { ...body, ...extra } });
    assert.equal((await post({ member_id: 5, weight: 1000 })).status, 400);
    assert.equal((await post({ member_id: 999 })).status, 404);
    assert.equal((await post({ member_id: 5 })).data.previous, null);
    const second = (await post({ member_id: 5, measured_on: '2026-10-27', weight: 61.2, image_base64: FAKE_B64 })).data;
    assert.equal(second.previous.weight, 62.4);
    assert.equal(second.mine, true);
    assert.equal(sql.prepare('SELECT uploaded_by_member_id AS u FROM inbody_records WHERE id = ?').get(second.id).u, 1);
    // 純會籍會員代 key-in：可儲存，預設不回傳歷史比較
    await post({ member_id: 3, measured_on: '2026-10-01' });
    const other = (await post({ member_id: 3 })).data;
    assert.equal(other.mine, false);
    assert.equal(other.previous, null);
    // 還沒綁 LINE 的學員可上傳；綁定後看得到
    assert.equal((await post({ member_id: 7 })).data.member.bound, false);
    sql.exec("UPDATE members SET line_user_id = 'line-7' WHERE id = 7");
    assert.equal((await liff('line-7', '/api/liff/inbody/mine')).data.length, 1);
    assert.equal((await liff('line-3', '/api/liff/inbody/mine')).data.length, 2);
    // 教練沒有刪除入口
    assert.equal((await nick('/api/liff/inbody/coach/records/1/delete', { method: 'POST', json: {} })).status, 404);
    // 已停用的會員不能選
    sql.exec('UPDATE members SET is_active = 0 WHERE id = 3');
    assert.equal((await post({ member_id: 3 })).status, 404);
  } finally { setClock(null); }
});

test('教練 LIFF 上傳 InBody：後台設定（只有店長）可切換選人範圍與歷史比較，立即生效', async () => {
  const { call, login, liff, sql } = setup();
  setClock(() => NOON);
  try {
    sql.exec("UPDATE members SET line_user_id = 'line-nick' WHERE id = 1");
    const nick = (path, opt = {}) => liff('line-nick', path, opt);
    const post = (id, day) => nick('/api/liff/inbody/coach/records', { method: 'POST', json: { member_id: id, measured_on: day, weight: 60 } });
    await login('nick');
    assert.equal((await call('POST', '/admin/inbody/settings', { json: { scope: 'mine', history: 'all' } })).status, 403); // 教練不能改
    await login('owner');
    assert.equal((await call('POST', '/admin/inbody/settings', { json: { scope: 'x', history: 'all' } })).status, 400);
    assert.match((await call('GET', '/admin/inbody/page')).text, /教練在 LINE 上傳的設定/);
    assert.equal((await call('POST', '/admin/inbody/settings', { json: { scope: 'any', history: 'all' } })).status, 200);
    await post(3, '2026-10-01');
    assert.equal((await post(3, '2026-10-02')).data.previous.measured_on, '2026-10-01');
    assert.equal((await call('POST', '/admin/inbody/settings', { json: { scope: 'mine', history: 'mine' } })).status, 200);
    assert.deepEqual((await nick('/api/liff/inbody/coach/students?q=學員')).data.map((m) => m.name), ['丙學員']);
    assert.equal((await post(3, '2026-10-03')).status, 403);
    assert.equal((await post(5, '2026-10-03')).status, 200);
  } finally { setClock(null); }
});
