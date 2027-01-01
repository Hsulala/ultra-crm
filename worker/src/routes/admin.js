// 後台（對應 app/routers/admin/*.py）。權限規則照原本：require_role 列出的角色＋super_admin。
import { Hono } from 'hono';
import { currentAdmin, requireRole, verifyLineIdToken, verifyPassword } from '../lib/auth.js';
import { HttpError, fail, parseBody, pathId, queryParam, readJson } from '../lib/http.js';
import { clearSession, readSession, writeSession } from '../lib/session.js';
import { clearAccount, clearFails, countFail, lockedMinutes, loginKeys } from '../lib/loginguard.js';
import { MIN_PASSWORD_LENGTH, bindLine, findByLine, markLogin, pendingLine, pendingLineSession, setPassword, unbindLine } from '../services/staff.js';
import { addDays, isDate, monthBounds, monthWeeks, nowMs, pad, taipeiParts, taipeiToday } from '../lib/time.js';
import { fromCents, money } from '../lib/money.js';
import { pyDumps, PyFloat } from '../lib/pyjson.js';
import { render } from '../render.js';
import { monthAvailabilityAll, SHIFTS as SHIFT_KEYS } from '../services/availability.js';
import { buildDayGrid, bookingOut, cancelBooking, cancelTrialBooking, cancelVenueBooking, createBooking, createTrialBooking, createVenueBooking, upcomingClasses, venueStudentsWithSessions } from '../services/bookings.js';
import { activeContractsForCoach, contractOut, createContract, membersForContract, membersForContracts } from '../services/contracts.js';
import {
  ADMIN_ROLE_LABELS, ITEM_CATEGORIES, adminAccountOut, assignShift, bindingCodeOut, createAdminAccount, generateBindingCode,
  itemOut, itemsGrouped, listActiveItems, listVenueCoaches, publishMonth, removeScheduleEntry, scheduleOut, venueCoachOut,
} from '../services/people.js';
import { CATEGORY_LABELS, CONTRACT_LABEL_SQL, PAYMENT_KIND_LABELS, applyMembershipPurchase, contractBalances, membershipMonths, coachClassCounts, createRevenueEntry, dailySummary, monthlyEntries, monthlySummary, paymentMethodSuggestions, revenueOut } from '../services/revenue.js';
import * as cash from '../services/cash.js';
import { canAccessMember } from '../services/inbody.js';
import { runImport } from '../services/legacy.js';
import { applyPlan, snapshot } from '../services/legacySync.js';
import { addWeeklyClass, importWeekly, removeWeeklyClass, weeklyClasses } from '../services/weeklyClasses.js';
import { importSchedule, removeScheduleClass } from '../services/scheduleClasses.js';
import { dismissProfile, linkAllSuggested, linkProfileToMember, pendingWithSuggestions } from '../services/profiles.js';
import { LEAVE_REASONS, createLeave, currentLeaves, daysBetween, deleteLeave, endLeave } from '../services/leaves.js';
import { KIND_LABELS, memberProfile, renewalWatch } from '../services/memberProfile.js';
import { MEMBER_KIND_SQL, releaseMenu } from '../services/people.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
export const admin = new Hono();

// 櫃檯工作：會員、合約、收款、現金對帳、排班（看）、場租教練。教練也會輪櫃檯，所以跟櫃檯帳號一樣能用；
// 例外是取消預約（教練只能取消自己的課）、登記會籍請假、別人學員的 InBody。營收報表、設定是店長以上，帳號管理只有超級管理者。
const FRONT_DESK = ['manager', 'front_desk', 'coach'];
const LEAVE_ROLES = ['manager', 'front_desk'];
// 教練帳號只能取消自己的課／體驗課（跟 LINE 上一樣）
const assertOwnClass = (user, row) => {
  if (user.role !== 'coach') return;
  if (!row) fail(404, '找不到這筆預約');
  if (user.linked_member_id == null) fail(403, '這個帳號還沒設定是哪位教練，請店長或櫃台取消');
  if (row.coach_id !== user.linked_member_id) fail(403, '只能取消自己的課，別人的課請找店長或櫃台');
};

// 品項價格在頁面 JSON 裡是 Python float（1500.0）
const itemsJson = async (db) => {
  const grouped = await itemsGrouped(db);
  for (const list of Object.values(grouped)) for (const it of list) it.price = it.price === null ? null : new PyFloat(it.price);
  return pyDumps(grouped);
};

// ---------- 登入 ----------
// 登入頁：一般帳密，或「用 LINE 登入」（/liff/admin-login/ 用 LIFF 拿 LINE ID Token 再送到 /admin/login/line）。
// 還沒綁定的 LINE：登入頁會請他輸入一次帳密，登入成功就順便綁定。
const loginPage = async (c, extra = {}, status = 200) => {
  const pending = pendingLine(await readSession(c, c.env.SESSION_SECRET_KEY));
  return render(c, 'admin/login.html', {
    denied: Boolean(Number(c.req.query('denied') ?? 0)), changed: Boolean(Number(c.req.query('changed') ?? 0)), error: null, line_pending: pending ? { name: pending.name } : null, ...extra,
  }, status);
};
admin.get('/login', (c) => loginPage(c));

admin.post('/login', async (c) => {
  const form = await c.req.parseBody().catch(() => ({}));
  const username = typeof form.username === 'string' ? form.username : null;
  const password = typeof form.password === 'string' ? form.password : null;
  if (username === null || password === null) fail(422, [{ type: 'missing', loc: ['body', username === null ? 'username' : 'password'], msg: 'Field required' }]);
  const db = c.get('db');
  const guard = loginKeys(c.req.header('cf-connecting-ip'), username);
  const wait = await lockedMinutes(db, guard);
  if (wait) return loginPage(c, { error: `輸錯太多次，請 ${wait} 分鐘後再試。忘記密碼請聯絡店長重設。` }, 429);
  const user = await db.first('SELECT * FROM admin_users WHERE username = ? LIMIT 1', username);
  if (!user || !user.is_active || !(await verifyPassword(password, user.password_hash))) {
    await countFail(db, guard);
    return loginPage(c, { error: '帳號或密碼錯誤' }, 401);
  }
  await clearFails(db, guard);
  // 剛剛用 LINE 驗證過、還沒綁定：帳密正確就把那個 LINE 綁到這個帳號
  const pending = pendingLine(await readSession(c, c.env.SESSION_SECRET_KEY));
  let msg = '';
  if (pending) {
    try { await bindLine(db, user.id, pending); msg = 'line_bound'; } catch (error) { if (!(error instanceof HttpError)) throw error; msg = 'line_taken'; }
  }
  await markLogin(db, user.id);
  await writeSession(c, c.env.SESSION_SECRET_KEY, { admin_user_id: user.id });
  return c.redirect(msg ? `/admin/?msg=${msg}` : '/admin', 303);
});

// LIFF 頁送來 LINE ID Token：已綁定就直接登入；還沒綁定就記下來，回登入頁輸入一次帳密完成綁定
admin.post('/login/line', async (c) => {
  const p = parseBody(await readJson(c), { id_token: 'str?' });
  const line = await verifyLineIdToken(c, p.id_token);
  const db = c.get('db');
  const user = await findByLine(db, line.sub);
  if (user && !user.is_active) fail(403, '這個後台帳號已被停用，請聯絡店長');
  if (user) {
    await markLogin(db, user.id);
    await writeSession(c, c.env.SESSION_SECRET_KEY, { admin_user_id: user.id });
    return c.json({ status: 'ok', redirect: '/admin/' });
  }
  await writeSession(c, c.env.SESSION_SECRET_KEY, pendingLineSession(line));
  return c.json({ status: 'unbound', redirect: '/admin/login' });
});
// 不要綁定：清掉剛剛的 LINE 驗證，回到一般登入
admin.post('/login/line/cancel', (c) => { clearSession(c); return c.redirect('/admin/login', 303); });

admin.post('/logout', (c) => { clearSession(c); return c.redirect('/admin/login', 303); });

// ---------- 我的帳號（每個人自己的：改密碼、綁定／解除 LINE 登入）----------
admin.get('/me/page', async (c) => {
  const user = await currentAdmin(c);
  return render(c, 'admin/me.html', { current_user: user, active: 'me', min_password_length: MIN_PASSWORD_LENGTH });
});
admin.post('/me/password', async (c) => {
  const user = await currentAdmin(c);
  const p = parseBody(await readJson(c), { current_password: 'str', new_password: 'str' });
  const db = c.get('db');
  // 目前的密碼輸錯跟登入算同一份次數
  const guard = loginKeys(c.req.header('cf-connecting-ip'), user.username);
  const wait = await lockedMinutes(db, guard);
  if (wait) fail(429, `輸錯太多次，請 ${wait} 分鐘後再試`);
  if (!(await verifyPassword(p.current_password, user.password_hash))) { await countFail(db, guard); fail(400, '目前的密碼不正確'); }
  await setPassword(db, user.id, p.new_password);
  await clearFails(db, guard);
  await writeSession(c, c.env.SESSION_SECRET_KEY, { admin_user_id: user.id }); // 這台裝置繼續登入，其他裝置要重新登入
  return c.json({ status: 'ok' });
});
// 從「我的帳號」按「綁定 LINE」：LIFF 頁拿到 ID Token 送來這裡
admin.post('/me/line', async (c) => {
  const user = await currentAdmin(c);
  const p = parseBody(await readJson(c), { id_token: 'str?' });
  const line = await verifyLineIdToken(c, p.id_token);
  await bindLine(c.get('db'), user.id, line);
  return c.json({ status: 'ok', redirect: '/admin/me/page?msg=line_bound' });
});
admin.post('/me/line/unbind', async (c) => {
  const user = await currentAdmin(c);
  await unbindLine(c.get('db'), user.id);
  return c.json({ status: 'ok' });
});

// ---------- 收款 ----------
// 收款表單＋現金結帳狀態＋今日收款：總覽的「今日工作台」（每個角色都有）和教練的「收款」頁共用
async function workbenchData(db, today, limit) {
  const [entries, itemsJs, payments, shiftStatus] = await Promise.all([
    db.all('SELECT * FROM revenue_details WHERE entry_date = ? ORDER BY id DESC', today), itemsJson(db), paymentMethodSuggestions(db), cash.dayStatus(db, today),
  ]);
  return {
    today, items_by_category_json: itemsJs, payment_method_suggestions: payments,
    today_entries: entries.slice(0, limit), today_entry_count: entries.length,
    category_labels: CATEGORY_LABELS, shift_status: shiftStatus, current_shift: cash.currentShift(),
  };
}
// 只有收款的一頁：教練手機下方分頁列直接點（總覽也有同一個工作台）
admin.get('/sales/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  return render(c, 'admin/sales.html', { current_user: user, active: 'sales', ...await workbenchData(c.get('db'), taipeiToday(), 50) });
});

// ---------- 總覽 ----------
export async function dashboard(c) {
  const user = await currentAdmin(c);
  const db = c.get('db');
  const today = taipeiToday();
  const d = c.req.query('d');
  if (d !== undefined && d !== '' && !isDate(d)) fail(500, 'Internal Server Error');
  const target = d ? d : today;
  const p = taipeiParts(nowMs());
  // 營收金額跟營收報表同一個規則，只有店長以上看得到（櫃台結帳前也不該先知道應有現金，見現金對帳頁）
  const seesRevenue = ['manager', 'super_admin'].includes(user.role);
  // 彼此無關的查詢同時送出
  const [daily, monthly, courseCount, venueCount, sheetCount, cashCents, grid, venueRows, bench, visitorCount] = await Promise.all([
    seesRevenue ? dailySummary(db, today) : null,
    seesRevenue ? monthlySummary(db, p.year, p.month) : null,
    db.value("SELECT count(*) FROM bookings WHERE slot_date = ? AND status <> 'cancelled'", today),
    db.value("SELECT count(*) FROM venue_bookings WHERE slot_date = ? AND status <> 'cancelled'", today),
    // 班表匯入、系統裡沒有同一時段預約的課
    db.value(`SELECT count(*) FROM schedule_classes s WHERE s.class_date = ?1
      AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.coach_id = s.coach_id AND b.slot_date = ?1 AND b.status <> 'cancelled' AND CAST(substr(b.slot_start_time, 1, 2) AS INTEGER) = s.hour)
      AND NOT EXISTS (SELECT 1 FROM venue_bookings v WHERE '場租' || v.slot_number = s.sheet AND v.slot_date = ?1 AND v.status = 'booked' AND CAST(substr(v.slot_start_time, 1, 2) AS INTEGER) = s.hour)`, today),
    seesRevenue ? db.value(`SELECT coalesce(CAST(round(sum(amount * 100)) AS INTEGER), 0) FROM revenue_details WHERE entry_date = ? AND ${cash.IS_CASH_SQL}`, today) : null,
    buildDayGrid(db, target),
    db.all('SELECT id, name FROM venue_rental_coaches WHERE is_active = 1 ORDER BY name, id'),
    workbenchData(db, today, 8),
    db.value('SELECT count(DISTINCT member_id) FROM checkins WHERE visit_date = ?', today),
  ]);
  const todayBookings = Number(courseCount) + Number(venueCount) + Number(sheetCount);
  // 「今天」卡片（只在看今天的時候顯示）：日期、問候、進館人數、接下來的課
  const todayCard = target === today ? {
    label: `${Number(today.slice(5, 7))}/${Number(today.slice(8, 10))}（${'日一二三四五六'[new Date(`${today}T00:00:00Z`).getUTCDay()]}）`,
    greeting: p.hour < 11 ? '早安' : p.hour < 18 ? '午安' : '晚安',
    visitors: Number(visitorCount),
    ...upcomingClasses(grid, p.hour),
  } : null;
  const contractOptions = Object.fromEntries(grid.columns.map((col) => [String(col.coach_id), col.contract_options]));
  const venueOptions = venueRows.map((v) => ({ id: v.id, name: v.name }));
  return render(c, 'admin/dashboard.html', {
    current_user: user, active: 'dashboard', ...bench, today_card: todayCard,
    revenue: seesRevenue ? { today: daily.total, month: monthly.total, today_cash: Number(cashCents) / 100 } : null, today_booking_count: todayBookings,
    can_cancel_all: user.role !== 'coach', my_coach_id: user.role === 'coach' ? user.linked_member_id : null,
    target_date: target, prev_date: addDays(target, -1), next_date: addDays(target, 1), is_today: target === today,
    hours: grid.hours, columns: grid.columns, venue_columns: grid.venue_columns, pilates_cells: grid.pilates_cells,
    contract_options_json: pyDumps(contractOptions), venue_coach_options_json: pyDumps(venueOptions), pilates_contract_options_json: pyDumps(grid.pilates_contract_options), trial_coaches_json: pyDumps(grid.columns.map((col) => ({ id: col.coach_id, name: col.coach_name }))),
  });
}

// ---------- 帳號 ----------
admin.get('/accounts/page', async (c) => {
  const user = await requireRole(c, 'super_admin');
  const db = c.get('db');
  const [accounts, coaches] = await Promise.all([
    db.all('SELECT a.*, m.name AS linked_member_name FROM admin_users a LEFT JOIN members m ON m.id = a.linked_member_id ORDER BY a.is_active DESC, a.created_at DESC, a.id DESC'),
    db.all("SELECT id, name, member_no FROM members WHERE role = 'coach' AND is_active = 1 ORDER BY name, id"),
  ]);
  return render(c, 'admin/accounts.html', { current_user: user, active: 'accounts', accounts, coaches, role_labels: ADMIN_ROLE_LABELS, min_password_length: MIN_PASSWORD_LENGTH });
});
admin.post('/accounts', async (c) => {
  await requireRole(c, 'super_admin');
  const p = parseBody(await readJson(c), { username: 'str', password: 'str', role: 'str', linked_member_id: 'int?' });
  if (p.password.length < MIN_PASSWORD_LENGTH) fail(400, `密碼至少要 ${MIN_PASSWORD_LENGTH} 個字`);
  if (p.linked_member_id != null && (await c.get('db').first('SELECT role FROM members WHERE id = ?', p.linked_member_id))?.role !== 'coach') fail(400, '只能對應到教練');
  return c.json(adminAccountOut(await createAdminAccount(c.get('db'), { ...p, username: p.username.trim() })));
});
// 忘記密碼：超級管理者直接設新密碼，再告訴對方
admin.post('/accounts/:id/password', async (c) => {
  const me = await requireRole(c, 'super_admin');
  const p = parseBody(await readJson(c), { password: 'str' });
  const db = c.get('db');
  const id = pathId(c, 'id');
  await setPassword(db, id, p.password);
  await clearAccount(db, (await db.first('SELECT username FROM admin_users WHERE id = ?', id)).username);
  if (id === me.id) await writeSession(c, c.env.SESSION_SECRET_KEY, { admin_user_id: id });
  return c.json({ status: 'success' });
});
// 員工離職、換手機：解除他的 LINE 登入（帳號本身不動）
admin.post('/accounts/:id/line/unbind', async (c) => {
  await requireRole(c, 'super_admin');
  await unbindLine(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});
// 教練帳號對應到哪一位教練（InBody 上傳範圍等「自己的學員」功能要用）
admin.post('/accounts/:id/linked-member', async (c) => {
  await requireRole(c, 'super_admin');
  const p = parseBody(await readJson(c), { member_id: 'int?' });
  const db = c.get('db');
  if (p.member_id != null && (await db.first('SELECT role FROM members WHERE id = ?', p.member_id))?.role !== 'coach') fail(400, '只能對應到教練');
  const meta = await db.run(`UPDATE admin_users SET linked_member_id = ?, updated_at = ${NOW_SQL} WHERE id = ?`, p.member_id ?? null, pathId(c, 'id'));
  if (!meta.changes) fail(404, '找不到這個帳號');
  return c.json({ status: 'success' });
});
admin.post('/accounts/:id/role', async (c) => {
  const user = await requireRole(c, 'super_admin');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { role: 'str' });
  if (!(p.role in ADMIN_ROLE_LABELS)) fail(400, '角色不正確');
  if (id === user.id) fail(400, '不能修改自己的角色');
  const meta = await c.get('db').run(`UPDATE admin_users SET role = ?, updated_at = ${NOW_SQL} WHERE id = ?`, p.role, id);
  if (!meta.changes) fail(404, '找不到這個帳號');
  return c.json({ status: 'success' });
});
admin.post('/accounts/:id/deactivate', async (c) => {
  const user = await requireRole(c, 'super_admin');
  const id = pathId(c, 'id');
  if (id === user.id) fail(400, '不能停用自己的帳號');
  const meta = await c.get('db').run(`UPDATE admin_users SET is_active = 0, updated_at = ${NOW_SQL} WHERE id = ?`, id);
  if (!meta.changes) fail(404, '找不到這個帳號');
  return c.json({ status: 'success' });
});
admin.post('/accounts/:id/activate', async (c) => {
  await requireRole(c, 'super_admin');
  const meta = await c.get('db').run(`UPDATE admin_users SET is_active = 1, updated_at = ${NOW_SQL} WHERE id = ?`, pathId(c, 'id'));
  if (!meta.changes) fail(404, '找不到這個帳號');
  return c.json({ status: 'success' });
});

// ---------- 約課 ----------
// allow_past（補登過去的日期）、allow_over（約超過剩餘堂數）：沒帶的話先回 409 問一次，畫面確認後才帶 true 重送
const pastRule = (p) => (p.allow_past ? 'allow' : 'ask');
admin.post('/bookings', async (c) => {
  await currentAdmin(c);
  const db = c.get('db');
  const p = parseBody(await readJson(c), { coach_id: 'int?', contract_id: 'int', slot_date: 'date', slot_start_time: 'time', allow_past: ['bool', false], allow_over: ['bool', false] });
  const contract = await db.first('SELECT * FROM contracts WHERE id = ?', p.contract_id);
  if (!contract) fail(404, '找不到合約');
  const b = await createBooking(db, { coachId: p.coach_id, contractId: p.contract_id, slotDate: p.slot_date, slotTime: p.slot_start_time, area: contract.course_type, createdById: p.coach_id, past: pastRule(p), over: p.allow_over ? 'allow' : 'ask' });
  return c.json(bookingOut(b));
});
// 店長、櫃台可以取消任何一堂；教練帳號只能取消自己的（跟 LINE 上一樣）
admin.post('/bookings/:id/cancel', async (c) => {
  const user = await currentAdmin(c);
  const db = c.get('db');
  const id = pathId(c, 'id');
  assertOwnClass(user, await db.first('SELECT coach_id FROM bookings WHERE id = ?', id));
  return c.json(bookingOut(await cancelBooking(db, id)));
});
// 體驗課：不需要合約，同時記一筆體驗費營收
admin.post('/trial-bookings', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), { coach_id: 'int', area: 'str', slot_date: 'date', slot_start_time: 'time', customer_name: 'str', customer_phone: 'str?', payment_method: 'str?', remittance_last5: 'str?', fee: 'float?', allow_past: ['bool', false] });
  if (p.remittance_last5 && !/^\d{5}$/.test(p.remittance_last5)) fail(400, '匯款末五碼必須是 5 位數字');
  const t = await createTrialBooking(c.get('db'), { ...p, admin_id: user.id, past: pastRule(p) });
  return c.json({ status: 'success', id: t.id });
});
admin.post('/trial-bookings/:id/cancel', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const id = pathId(c, 'id');
  assertOwnClass(user, await db.first('SELECT coach_id FROM trial_bookings WHERE id = ?', id));
  return c.json({ status: 'success', ...(await cancelTrialBooking(db, id)) });
});
admin.post('/venue-bookings', async (c) => {
  await currentAdmin(c);
  const p = parseBody(await readJson(c), { venue_coach_id: 'int', customer_name: 'str', party_size: ['int', 1], area: ['str', 'strength'], slot_date: 'date', slot_start_time: 'time', slot_number: 'int', customer_phone: 'str?', allow_past: ['bool', false] });
  const b = await createVenueBooking(c.get('db'), { ...p, past: pastRule(p) });
  return c.json({ status: 'success', id: b.id });
});
admin.post('/venue-bookings/:id/cancel', async (c) => {
  await requireRole(c, 'manager', 'front_desk');
  await cancelVenueBooking(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});

// ---------- 會員 ----------
const PAGE_SIZE = 50;
// 下一個會員編號 UF0001…（取目前最大的 UF 編號 +1）
export async function nextMemberNo(db) {
  const max = Number(await db.value("SELECT coalesce(max(CAST(substr(member_no, 3) AS INTEGER)), 0) FROM members WHERE member_no GLOB 'UF[0-9]*'"));
  return `UF${String(max + 1).padStart(4, '0')}`;
}
const memberOut = (m) => ({ id: m.id, member_no: m.member_no, name: m.name, role: m.role, phone: m.phone ?? null, note: m.note ?? null, membership_start_date: m.membership_start_date, membership_active_until: m.membership_active_until, membership_card_no: m.membership_card_no ?? null });
// 電話只留數字比對（0912-345-678、0912 345 678 都找得到）
const phoneDigits = (s) => String(s ?? '').replace(/\D/g, '');
const PHONE_SQL = "replace(replace(replace(replace(coalesce(m.phone, ''), '-', ''), ' ', ''), '(', ''), ')', '')";

admin.get('/members/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const today = taipeiToday();
  const q = (c.req.query('q') ?? '').trim() || null;
  const kind = ['student', 'membership', 'venue_student', 'coach', 'on_leave'].includes(c.req.query('kind')) ? c.req.query('kind') : '';
  let page = queryParam(c, 'page', 'int', 1);
  const conds = []; const args = [];
  if (q) {
    const digits = phoneDigits(q);
    conds.push(`(m.name LIKE ? OR m.member_no LIKE ?${digits.length >= 3 ? ` OR ${PHONE_SQL} LIKE ?` : ''})`);
    args.push(`%${q}%`, `%${q}%`, ...(digits.length >= 3 ? [`%${digits}%`] : []));
  }
  if (kind === 'on_leave') { conds.push('EXISTS (SELECT 1 FROM membership_leaves l WHERE l.member_id = m.id AND l.start_date <= ? AND l.end_date >= ?)'); args.push(today, today); }
  else if (kind) { conds.push(`(${MEMBER_KIND_SQL}) = ?`); args.push(kind); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = Number(await db.value(`SELECT count(*) FROM members m ${where}`, ...args));
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(page, 1), pages);
  const members = await db.all(`SELECT m.*, (${MEMBER_KIND_SQL}) AS kind FROM members m ${where} ORDER BY m.created_at DESC, m.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, ...args);
  const onLeave = await currentLeaves(db, members.map((m) => m.id), today);
  for (const m of members) {
    m.leave = onLeave.get(m.id) ?? null;
    m.ms_days_left = m.membership_active_until ? daysBetween(today, m.membership_active_until) : null;
  }
  // 續約追蹤只在沒有搜尋／篩選時顯示（找人時名單直接在上面，不被擋住）
  const [{ pending, linkable }, watch] = await Promise.all([pendingWithSuggestions(db), q || kind ? null : renewalWatch(db, today)]);
  return render(c, 'admin/members.html', { current_user: user, active: 'members', pending, linkable, members, q: q ?? '', kind, page, pages, total, watch, today });
});

// 會員詳細頁：會籍、請假、合約剩餘堂數、接下來的課、到訪、InBody、付款，一頁看完
admin.get('/members/:id/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const profile = await memberProfile(c.get('db'), pathId(c, 'id'));
  if (!profile) fail(404, '找不到會員');
  // InBody 照原本的規則：教練只看得到自己學員的
  const inbodyHidden = user.role === 'coach' && !(user.linked_member_id != null && await canAccessMember(c.get('db'), user, profile.member.id));
  if (inbodyHidden) profile.inbody = [];
  return render(c, 'admin/member_detail.html', { current_user: user, active: 'members', ...profile, inbody_hidden: inbodyHidden, can_leave: user.role !== 'coach', today: taipeiToday(), leave_reasons: LEAVE_REASONS, kind_labels: KIND_LABELS, category_labels: CATEGORY_LABELS });
});
// 修改基本資料：姓名、電話、備註、會員編號
admin.post('/members/:id/profile', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { name: 'str', member_no: 'str?', phone: 'str?', note: 'str?' });
  const name = p.name.trim();
  if (!name) fail(400, '姓名不可空白');
  const old = await db.first('SELECT * FROM members WHERE id = ?', id);
  if (!old) fail(404, '找不到會員');
  const memberNo = (p.member_no ?? '').trim() || old.member_no;
  if (memberNo !== old.member_no && await db.first('SELECT id FROM members WHERE member_no = ? AND id <> ?', memberNo, id)) fail(400, '會員編號已被其他會員使用');
  const m = await db.first(`UPDATE members SET name = ?, member_no = ?, phone = ?, note = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`,
    name, memberNo, (p.phone ?? '').trim() || null, (p.note ?? '').trim() || null, id);
  return c.json(memberOut(m));
});

// ---------- 會籍請假 ----------
// 登記、刪除請假：店長和櫃檯；教練只能銷假
admin.post('/members/:id/leaves', async (c) => {
  const user = await requireRole(c, ...LEAVE_ROLES);
  const p = parseBody(await readJson(c), { start_date: 'date', end_date: 'date', reason: 'str', note: 'str?' });
  return c.json(await createLeave(c.get('db'), { memberId: pathId(c, 'id'), startDate: p.start_date, endDate: p.end_date, reason: p.reason, note: p.note?.trim() || null, adminId: user.id }));
});
// 銷假（提前回來）：return_date＝回來的第一天，預設今天。教練常幫忙顧櫃台，進館掃碼時也能按
admin.post('/members/:id/leaves/:leaveId/end', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const p = parseBody((await readJson(c)) ?? {}, { return_date: 'date?' });
  return c.json(await endLeave(c.get('db'), { memberId: pathId(c, 'id'), leaveId: pathId(c, 'leaveId'), returnDate: p.return_date ?? taipeiToday() }));
});
admin.post('/members/:id/leaves/:leaveId/delete', async (c) => {
  await requireRole(c, ...LEAVE_ROLES);
  return c.json(await deleteLeave(c.get('db'), { memberId: pathId(c, 'id'), leaveId: pathId(c, 'leaveId') }));
});
// 營收「客人姓名」建議清單（學員、會員；不含教練）
admin.get('/members/names', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  return c.json(await c.get('db').all("SELECT name, member_no FROM members WHERE is_active = 1 AND (role IS NULL OR role = 'student') ORDER BY name"));
});
admin.post('/members', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const p = parseBody(await readJson(c), { member_no: 'str?', name: 'str', role: 'str', membership_start_date: 'date?', membership_active_until: 'date?', phone: 'str?', note: 'str?' });
  if (!['student', 'coach'].includes(p.role)) fail(400, 'role 必須是 student 或 coach');
  if (!p.member_no || !String(p.member_no).trim()) p.member_no = await nextMemberNo(db);
  if (await db.first('SELECT id FROM members WHERE member_no = ?', p.member_no)) fail(400, '會員編號已存在');
  const m = await db.first('INSERT INTO members (member_no, name, role, membership_start_date, membership_active_until, phone, note) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
    p.member_no, p.name, p.role, p.membership_start_date, p.membership_active_until, (p.phone ?? '').trim() || null, (p.note ?? '').trim() || null);
  return c.json(memberOut(m));
});
admin.post('/members/:id/membership', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { membership_start_date: 'date?', membership_active_until: 'date?' });
  const m = await c.get('db').first(`UPDATE members SET membership_start_date = ?, membership_active_until = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`, p.membership_start_date, p.membership_active_until, id);
  if (!m) fail(404, '找不到會員');
  return c.json(memberOut(m));
});
// 待核對的 LINE 自助登記：櫃檯確認是本人後連到會員（等於替他綁定 LINE），或略過
admin.post('/line-profiles/:id/link', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), { member_id: 'int' });
  const { member } = await linkProfileToMember(c.get('db'), c.env, { profileId: pathId(c, 'id'), memberId: p.member_id, by: { adminId: user.id } });
  return c.json({ status: 'success', name: member.name });
});
// 批次：姓名（或會員編號提示）明確對到唯一一位學員的，一次連結；同名、對不到的留給人工
admin.post('/line-profiles/link-suggested', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  return c.json({ status: 'success', ...await linkAllSuggested(c.get('db'), c.env, { adminId: user.id }) });
});
admin.post('/line-profiles/:id/dismiss', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  await dismissProfile(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});
admin.post('/members/:id/binding-code', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const id = pathId(c, 'id');
  const db = c.get('db');
  if (!await db.first('SELECT id FROM members WHERE id = ?', id)) fail(404, '找不到會員');
  return c.json(bindingCodeOut(await generateBindingCode(db, { memberId: id, createdByAdminId: user.id })));
});

// 解除 LINE 綁定：只清掉 LINE 帳號、選單退回通用版；身分（學員／教練）不變，之後可以再發綁定碼
admin.post('/members/:id/unbind', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const m = await db.first('SELECT id, line_user_id FROM members WHERE id = ?', pathId(c, 'id'));
  if (!m) fail(404, '找不到會員');
  if (m.line_user_id) {
    await db.run(`UPDATE members SET line_user_id = NULL, updated_at = ${NOW_SQL} WHERE id = ?`, m.id);
    await releaseMenu(c.get('db'), c.env, m.line_user_id);
  }
  return c.json({ status: 'success' });
});

// 刪除會員：沒有任何合約、上課、預約、營收紀錄才真的刪；有紀錄就改成停用（歷史資料才對得上）
admin.post('/members/:id/delete', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const m = await db.first('SELECT * FROM members WHERE id = ?', pathId(c, 'id'));
  if (!m) fail(404, '找不到會員');
  const used = await db.first(`SELECT
      EXISTS (SELECT 1 FROM contract_members WHERE member_id = ?1)
      OR EXISTS (SELECT 1 FROM contracts WHERE coach_id = ?1)
      OR EXISTS (SELECT 1 FROM class_records WHERE actual_teaching_coach_id = ?1 OR logged_by_id = ?1)
      OR EXISTS (SELECT 1 FROM bookings WHERE coach_id = ?1 OR created_by_id = ?1)
      OR EXISTS (SELECT 1 FROM revenue_details WHERE coach_id = ?1 OR customer_name = ?2)
      OR EXISTS (SELECT 1 FROM schedules WHERE coach_id = ?1)
      OR EXISTS (SELECT 1 FROM coach_shift_patterns WHERE coach_id = ?1)
      OR EXISTS (SELECT 1 FROM weekly_classes WHERE coach_id = ?1)
      OR EXISTS (SELECT 1 FROM schedule_classes WHERE coach_id = ?1)
      OR EXISTS (SELECT 1 FROM checkins WHERE member_id = ?1)
      OR EXISTS (SELECT 1 FROM inbody_records WHERE member_id = ?1)
      OR EXISTS (SELECT 1 FROM admin_users WHERE linked_member_id = ?1) AS used`, m.id, m.name);
  if (m.line_user_id) await releaseMenu(c.get('db'), c.env, m.line_user_id);
  if (used?.used) {
    await db.run(`UPDATE members SET is_active = 0, line_user_id = NULL, updated_at = ${NOW_SQL} WHERE id = ?`, m.id);
    return c.json({ status: 'deactivated', message: `${m.name} 有歷史紀錄，已改成停用（資料保留）` });
  }
  await db.batch([db.prep('DELETE FROM binding_codes WHERE member_id = ?', [m.id]), db.prep('DELETE FROM members WHERE id = ?', [m.id])]);
  return c.json({ status: 'deleted', message: `已刪除 ${m.name}` });
});
admin.post('/members/:id/activate', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const meta = await c.get('db').run(`UPDATE members SET is_active = 1, updated_at = ${NOW_SQL} WHERE id = ?`, pathId(c, 'id'));
  if (!meta.changes) fail(404, '找不到會員');
  return c.json({ status: 'success' });
});

// ---------- 合約 ----------
const VIEW_LABELS = { open: '還有剩餘堂數', done: '已上完', refunded: '已退費', all: '全部' };

admin.get('/contracts/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  let view = c.req.query('view') ?? 'open';
  if (!(view in VIEW_LABELS)) view = 'open';
  const course = c.req.query('course') ?? '';
  let page = queryParam(c, 'page', 'int', 1);
  const q = (c.req.query('q') ?? '').trim();

  const cond = [];
  const args = [];
  if (view === 'open') cond.push("c.status <> 'refunded' AND c.used_sessions < c.total_sessions");
  else if (view === 'done') cond.push("c.status <> 'refunded' AND c.used_sessions >= c.total_sessions");
  else if (view === 'refunded') cond.push("c.status = 'refunded'");
  if (course === 'strength' || course === 'pilates') { cond.push('c.course_type = ?'); args.push(course); }
  if (q) {
    cond.push(`(c.contract_no LIKE ? OR c.id IN (SELECT cm.contract_id FROM contract_members cm JOIN members m ON m.id = cm.member_id WHERE m.name LIKE ?)
      OR c.coach_id IN (SELECT id FROM members WHERE role = 'coach' AND name LIKE ?) OR c.venue_coach_id IN (SELECT id FROM venue_rental_coaches WHERE name LIKE ?))`);
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  const total = Number(await db.value(`SELECT count(*) FROM contracts c ${where}`, ...args));
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(page, 1), pages);
  const contracts = await db.all(`SELECT c.* FROM contracts c ${where} ORDER BY c.purchase_date DESC, c.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, ...args);

  const ids = contracts.map((x) => x.id);
  const [coachRows, venueRows, students, sessionRows, studentList, venueCoaches] = await Promise.all([
    db.all("SELECT * FROM members WHERE role = 'coach' ORDER BY id"),
    db.all('SELECT id, name FROM venue_rental_coaches'),
    membersForContracts(db, ids),
    ids.length ? db.all(`SELECT * FROM contract_sessions WHERE contract_id IN (${ids.map(() => '?').join(',')}) ORDER BY session_no, id`, ...ids) : [],
    db.all("SELECT * FROM members WHERE role = 'student' ORDER BY name, id"),
    db.all('SELECT * FROM venue_rental_coaches WHERE is_active = 1 ORDER BY id'),
  ]);
  const balances = await contractBalances(db, ids);
  const coachNames = new Map(coachRows.map((m) => [m.id, m.name]));
  const venueNames = new Map(venueRows.map((v) => [v.id, v.name]));
  const sessions = new Map(ids.map((id) => [id, []]));
  for (const s of sessionRows) sessions.get(s.contract_id).push(s);
  const rows = contracts.map((x) => {
    const coachName = x.coach_id != null ? (coachNames.get(x.coach_id) ?? '未知') : `${venueNames.get(x.venue_coach_id) ?? '未知'}（場租）`;
    const list = sessions.get(x.id) ?? [];
    const dated = list.map((s) => s.session_date).filter(Boolean).sort();
    return {
      id: x.id, contract_no: x.contract_no, student_names: (students.get(x.id) ?? []).map((m) => m.name).join('、'), coach_name: coachName,
      course_type: x.course_type, status: x.status, total_sessions: x.total_sessions, used_sessions: x.used_sessions, purchase_date: x.purchase_date,
      expiry_date: x.expiry_date, unit_price: Number(x.unit_price), note: x.note, balance: balances.get(x.id), sessions: list, last_session: dated.length ? dated[dated.length - 1] : null,
      edit_json: JSON.stringify({ id: x.id, contract_no: x.contract_no ?? '', coach: x.coach_id != null ? `m-${x.coach_id}` : `v-${x.venue_coach_id}`, course_type: x.course_type,
        purchase_date: x.purchase_date, unit_price: Number(x.unit_price), total_sessions: x.total_sessions, used_sessions: x.used_sessions, status: x.status, note: x.note ?? '',
        member_ids: (students.get(x.id) ?? []).map((m) => m.id) }),
    };
  });
  return render(c, 'admin/contracts.html', {
    current_user: user, active: 'contracts', contracts: rows, coaches: coachRows, venue_coaches: venueCoaches, students: studentList,
    q, view, course, view_labels: VIEW_LABELS, page, pages, total,
  });
});

// 營收登記表單的「對應合約」選單：還沒上完或還有未收款的合約，附應收／已收
admin.get('/contracts/options', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const rows = await db.all("SELECT c.id, c.contract_no, c.purchase_date FROM contracts c WHERE c.status = 'active' ORDER BY c.purchase_date DESC, c.id DESC LIMIT 400");
  const balances = await contractBalances(db, rows.map((r) => r.id));
  const names = await membersForContracts(db, rows.map((r) => r.id));
  return c.json(rows.map((r) => ({ id: r.id, contract_no: r.contract_no, purchase_date: r.purchase_date, students: (names.get(r.id) ?? []).map((m) => m.name).join('、'), ...balances.get(r.id) })));
});

admin.post('/contracts', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const p = parseBody(await readJson(c), {
    coach_id: 'int?', venue_coach_id: 'int?', member_ids: ['intList', () => []], course_type: ['str', 'strength'], purchase_date: 'date', unit_price: 'float',
    total_sessions: 'int', contract_no: 'str?', status: ['str', 'active'], expiry_date: 'date?', new_student_name: 'str?', new_student_phone: 'str?',
  });
  if ((p.coach_id == null) === (p.venue_coach_id == null)) fail(400, '請選擇一位教練');
  if (p.coach_id != null) {
    const coach = await db.first('SELECT * FROM members WHERE id = ?', p.coach_id);
    if (!coach || coach.role !== 'coach') fail(400, 'coach_id 不是有效的教練');
  } else if (!await db.first('SELECT id FROM venue_rental_coaches WHERE id = ?', p.venue_coach_id)) fail(400, 'venue_coach_id 不是有效的場租教練');
  if (p.member_ids.length) {
    const unique = [...new Set(p.member_ids)];
    const found = Number(await db.value(`SELECT count(*) FROM members WHERE id IN (${unique.map(() => '?').join(',')})`, ...unique));
    if (found !== unique.length) fail(400, 'member_ids 裡有不存在的會員');
  }
  if (!p.member_ids.length && !p.new_student_name) fail(400, '請至少選一位既有學員，或填新學員姓名');
  return c.json(contractOut(await createContract(db, p)));
});

// 修改合約：教練、學員（1～2 位）、類型、日期、單價、堂數、已上堂數、狀態、備註
admin.post('/contracts/:id', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const id = pathId(c, 'id');
  const old = await db.first('SELECT * FROM contracts WHERE id = ?', id);
  if (!old) fail(404, '找不到合約');
  const p = parseBody(await readJson(c), {
    coach_id: 'int?', venue_coach_id: 'int?', member_ids: ['intList', () => []], course_type: 'str', purchase_date: 'date', unit_price: 'float',
    total_sessions: 'int', used_sessions: 'int', contract_no: 'str?', status: 'str', note: 'str?',
  });
  if ((p.coach_id == null) === (p.venue_coach_id == null)) fail(400, '請選擇一位教練');
  if (!['strength', 'pilates'].includes(p.course_type)) fail(400, '課程類型不正確');
  if (!['active', 'free', 'refunded'].includes(p.status)) fail(400, '狀態不正確');
  if (p.venue_coach_id != null && p.course_type !== 'pilates') fail(400, '場租教練只能開皮拉提斯合約');
  if (p.total_sessions < 1 || p.used_sessions < 0) fail(400, '堂數不正確');
  if (p.coach_id != null && (await db.first('SELECT role FROM members WHERE id = ?', p.coach_id))?.role !== 'coach') fail(400, '教練不存在');
  if (p.venue_coach_id != null && !await db.first('SELECT id FROM venue_rental_coaches WHERE id = ?', p.venue_coach_id)) fail(400, '場租教練不存在');
  const ids = [...new Set(p.member_ids)];
  if (!ids.length) fail(400, '合約至少要有一位學員');
  if (ids.length > 2) fail(400, '合約最多兩位學員（1對2）');
  if (Number(await db.value(`SELECT count(*) FROM members WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)) !== ids.length) fail(400, '學員不存在');
  await db.batch([
    db.prep(`UPDATE contracts SET contract_no = ?, coach_id = ?, venue_coach_id = ?, course_type = ?, purchase_date = ?, unit_price = ?, total_sessions = ?, used_sessions = ?,
      status = ?, note = ?, updated_at = ${NOW_SQL} WHERE id = ?`,
    [p.contract_no || null, p.coach_id ?? null, p.venue_coach_id ?? null, p.course_type, p.purchase_date, p.unit_price, p.total_sessions, p.used_sessions, p.status, p.note || null, id]),
    db.prep('DELETE FROM contract_members WHERE contract_id = ?', [id]),
    ...ids.map((m) => db.prep('INSERT INTO contract_members (contract_id, member_id) VALUES (?, ?)', [id, m])),
  ]);
  return c.json({ status: 'success' });
});

// 刪除合約：只有「沒上過課、沒有預約、沒有掛營收」的合約能刪（例如建錯的）；有紀錄的請改狀態或修改
admin.post('/contracts/:id/delete', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const id = pathId(c, 'id');
  const k = await db.first('SELECT * FROM contracts WHERE id = ?', id);
  if (!k) fail(404, '找不到合約');
  const u = await db.first(`SELECT (SELECT count(*) FROM contract_sessions WHERE contract_id = ?1) s, (SELECT count(*) FROM class_records WHERE contract_id = ?1) r,
    (SELECT count(*) FROM bookings WHERE contract_id = ?1 AND status <> 'cancelled') b, (SELECT count(*) FROM revenue_details WHERE contract_id = ?1) v`, id);
  const why = [u.s || k.used_sessions ? '已經有上課紀錄' : '', u.b ? `還有 ${u.b} 筆預約` : '', u.v ? `有 ${u.v} 筆營收掛在這份合約` : ''].filter(Boolean);
  if (why.length) fail(400, `這份合約${why.join('、')}，不能刪除。建錯資料請用「修改」，退費請把狀態改成「已退費」。`);
  await db.batch([
    db.prep('DELETE FROM bookings WHERE contract_id = ?', [id]),
    db.prep('DELETE FROM contract_members WHERE contract_id = ?', [id]),
    db.prep('DELETE FROM contracts WHERE id = ?', [id]),
  ]);
  return c.json({ status: 'deleted' });
});

// ---------- 排班 ----------
const SHIFT_ORDER = ['morning', 'afternoon', 'evening'];
const SHIFT_SHORT = { morning: '早', afternoon: '中', evening: '晚' };

admin.get('/schedule/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const today = taipeiToday();
  const year = queryParam(c, 'year', 'int', null) || Number(today.slice(0, 4));
  const month = queryParam(c, 'month', 'int', null) || Number(today.slice(5, 7));
  if (month < 1 || month > 12) fail(500, 'Internal Server Error');
  const [start, end] = monthBounds(year, month);
  const entries = await db.all('SELECT * FROM schedules WHERE work_date >= ? AND work_date < ? ORDER BY work_date, shift, id', start, end);
  const coachNames = new Map((await db.all("SELECT id, name FROM members WHERE role = 'coach'")).map((m) => [m.id, m.name]));
  const adminNames = new Map((await db.all('SELECT id, username FROM admin_users WHERE is_active = 1')).map((a) => [a.id, a.username]));
  const byDay = {};
  for (const e of entries) {
    const assignee = e.staff_name ?? (e.coach_id ? coachNames.get(e.coach_id) : adminNames.get(e.admin_user_id));
    (byDay[e.work_date] ??= []).push({ id: e.id, shift_short: SHIFT_SHORT[e.shift] ?? e.shift, shift: e.shift, assignee: assignee || '未知', coach_id: e.coach_id, admin_user_id: e.admin_user_id, status: e.status });
  }
  for (const list of Object.values(byDay)) list.sort((a, b) => (SHIFT_ORDER.includes(a.shift) ? SHIFT_ORDER.indexOf(a.shift) : 99) - (SHIFT_ORDER.includes(b.shift) ? SHIFT_ORDER.indexOf(b.shift) : 99));
  const weeks = monthWeeks(year, month).map((week) => week.map((day) => ({ date: day, day: Number(day.slice(8)), in_month: Number(day.slice(5, 7)) === month, is_today: day === today, entries: byDay[day] ?? [] })));
  const coaches = await db.all("SELECT * FROM members WHERE role = 'coach' ORDER BY id");
  const staff = await db.all('SELECT * FROM admin_users WHERE is_active = 1 ORDER BY username, id');
  // 教練自己在 LIFF 填的固定班型＋例外：{ 日期: { 班別: [可以上班的教練姓名] } }，給排班時參考
  const avail = await monthAvailabilityAll(db, year, month);
  const availByDay = {};
  for (const x of coaches.filter((m) => m.is_active)) {
    for (const [date, shifts] of Object.entries(avail[x.id] ?? {})) {
      for (const sh of shifts) ((availByDay[date] ??= {})[sh] ??= []).push(x.name);
    }
  }
  return render(c, 'admin/schedule.html', {
    availability_json: pyDumps(availByDay), weekly: await weeklyClasses(db), can_edit_weekly: ['manager', 'super_admin'].includes(user.role),
    current_user: user, active: 'schedule', today, year, month, weeks, coaches,
    prev_year: month === 1 ? year - 1 : year, prev_month: month === 1 ? 12 : month - 1, next_year: month === 12 ? year + 1 : year, next_month: month === 12 ? 1 : month + 1,
    schedule_by_day_json: pyDumps(byDay), coaches_json: pyDumps(coaches.map((x) => ({ id: x.id, name: x.name }))), staff_json: pyDumps(staff.map((a) => ({ id: a.id, name: a.username }))),
    staff_names_json: pyDumps((await db.all('SELECT DISTINCT staff_name FROM schedules WHERE staff_name IS NOT NULL ORDER BY staff_name')).map((r) => r.staff_name)),
  });
});
// 平常的課（每週固定時段）
admin.post('/weekly-classes', async (c) => {
  await requireRole(c, 'manager');
  await addWeeklyClass(c.get('db'), parseBody(await readJson(c), { coach_id: 'int', weekday: 'int', start_time: 'str', students: 'str', course_type: 'str?' }));
  return c.json({ status: 'success' });
});
admin.post('/weekly-classes/import', async (c) => {
  await requireRole(c, 'super_admin');
  const body = await readJson(c);
  return c.json(await importWeekly(c.get('db'), body ?? {}, body?.commit === true));
});
admin.post('/weekly-classes/:id/remove', async (c) => {
  await requireRole(c, 'manager');
  await removeWeeklyClass(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});
// 館方班表上實際約的課：匯入（先試跑）、移除
const importBatch = (prefix) => { const p = taipeiParts(nowMs()); return `${prefix}-${p.year}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}`; };
admin.post('/schedule-classes/import', async (c) => {
  await requireRole(c, 'super_admin');
  const body = await readJson(c);
  return c.json(await importSchedule(c.get('db'), body, { batch: importBatch('schedule'), commit: body?.commit === true }));
});
admin.post('/schedule-classes/:id/remove', async (c) => {
  await requireRole(c, 'manager', 'front_desk');
  await removeScheduleClass(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});
// 每天印紙本用：當日各教練班別＋每一堂課（時間、學生、課程、簽到狀態）
const AREA_LABELS = { strength: '重訓', pilates: '皮拉提斯' };
const STATUS_LABELS = { booked: '未簽', completed: '已簽到', no_show: '未到' };
admin.get('/day/print', async (c) => {
  const user = await currentAdmin(c);
  const db = c.get('db');
  const d = c.req.query('d');
  if (d !== undefined && d !== '' && !isDate(d)) fail(422, '日期格式不正確');
  const date = d || taipeiToday();
  const grid = await buildDayGrid(db, date);
  const adminNames = new Map((await db.all('SELECT id, username FROM admin_users')).map((a) => [a.id, a.username]));
  const staffRows = await db.all('SELECT shift, admin_user_id, staff_name FROM schedules WHERE work_date = ? AND coach_id IS NULL ORDER BY id', date);
  const shiftRows = await db.all('SELECT shift, coach_id FROM schedules WHERE work_date = ? AND coach_id IS NOT NULL ORDER BY id', date);
  const coachShifts = grid.columns.map((col) => ({ name: col.coach_name, shifts: SHIFT_KEYS.map((k) => shiftRows.some((r) => r.coach_id === col.coach_id && r.shift === k)) }))
    .filter((x) => x.shifts.some(Boolean));
  const staffShifts = SHIFT_KEYS.map((k) => staffRows.filter((r) => r.shift === k).map((r) => r.staff_name ?? adminNames.get(r.admin_user_id) ?? '?'));
  const lessons = [];
  const push = (hour, area, coach, students, cell) => lessons.push({
    time: hour.slice(0, 5), area, coach, students,
    status: cell.kind === 'trial' ? '體驗' : cell.status ? STATUS_LABELS[cell.status] ?? cell.status : '',
  });
  for (const h of grid.hours) {
    for (const col of grid.columns) for (const cell of col.cells[h] ?? []) push(h, AREA_LABELS.strength, col.coach_name, cell.students ?? cell.label, cell);
    for (const cell of grid.pilates_cells[h] ?? []) push(h, AREA_LABELS.pilates, cell.coach, cell.students, cell);
    for (const col of grid.venue_columns) for (const cell of col.cells[h] ?? []) push(h, '場租', cell.coach, cell.students, cell);
  }
  const order = { 重訓: 0, 皮拉提斯: 1, 場租: 2 };
  lessons.sort((a, b) => a.time.localeCompare(b.time) || (order[a.area] ?? 9) - (order[b.area] ?? 9) || a.coach.localeCompare(b.coach));
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  return render(c, 'admin/day_print.html', {
    current_user: user, date, weekday: WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()], prev_date: addDays(date, -1), next_date: addDays(date, 1),
    coach_shifts: coachShifts, staff_shifts: staffShifts, has_staff: staffShifts.some((x) => x.length), lessons,
  });
});
admin.get('/schedule', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const year = queryParam(c, 'year', 'int'); const month = queryParam(c, 'month', 'int');
  if (year === null || month === null) fail(422, [['year', year], ['month', month]].filter(([, v]) => v === null).map(([k]) => ({ type: 'missing', loc: ['query', k], msg: 'Field required', input: null })));
  const [start, end] = monthBounds(year, month);
  return c.json((await c.get('db').all('SELECT * FROM schedules WHERE work_date >= ? AND work_date < ? ORDER BY work_date, shift, id', start, end)).map(scheduleOut));
});
admin.post('/schedule', async (c) => {
  await requireRole(c, 'manager');
  const p = parseBody(await readJson(c), { work_date: 'date', shift: 'str', coach_id: 'int?', admin_user_id: 'int?', staff_name: 'str?' });
  return c.json(scheduleOut(await assignShift(c.get('db'), p)));
});
admin.post('/schedule/publish', async (c) => {
  await requireRole(c, 'manager');
  const p = parseBody(await readJson(c), { year: 'int', month: 'int' });
  if (p.month < 1 || p.month > 12) fail(500, 'Internal Server Error');
  return c.json({ status: 'success', published_count: await publishMonth(c.get('db'), p.year, p.month) });
});
admin.post('/schedule/:id/remove', async (c) => {
  await requireRole(c, 'manager');
  await removeScheduleEntry(c.get('db'), pathId(c, 'id'));
  return c.json({ status: 'success' });
});

// ---------- 場租教練 ----------
admin.get('/venue-coaches/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  return render(c, 'admin/venue_coaches.html', { current_user: user, active: 'venue-coaches', coaches: await listVenueCoaches(c.get('db')) });
});
// 場租約課選學生：每位場租教練還有堂數的重訓學生（同一組人的合約加總）
admin.get('/venue-coaches/students', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  return c.json(await venueStudentsWithSessions(c.get('db'), taipeiToday()));
});
admin.post('/venue-coaches', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), { name: 'str', phone: 'str?' });
  return c.json(venueCoachOut(await c.get('db').first('INSERT INTO venue_rental_coaches (name, phone) VALUES (?, ?) RETURNING *', p.name.trim(), p.phone)));
});
admin.post('/venue-coaches/:id', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { name: 'str', phone: 'str?' });
  const v = await c.get('db').first(`UPDATE venue_rental_coaches SET name = ?, phone = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`, p.name.trim(), p.phone, id);
  if (!v) fail(404, '找不到場租教練');
  return c.json(venueCoachOut(v));
});
for (const [action, active] of [['deactivate', 0], ['activate', 1]]) {
  admin.post(`/venue-coaches/:id/${action}`, async (c) => {
    await requireRole(c, ...FRONT_DESK);
    const meta = await c.get('db').run(`UPDATE venue_rental_coaches SET is_active = ?, updated_at = ${NOW_SQL} WHERE id = ?`, active, pathId(c, 'id'));
    if (!meta.changes) fail(404, '找不到場租教練');
    return c.json({ status: 'success' });
  });
}
admin.post('/venue-coaches/:id/binding-code', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const id = pathId(c, 'id');
  const db = c.get('db');
  if (!await db.first('SELECT id FROM venue_rental_coaches WHERE id = ?', id)) fail(404, '找不到場租教練');
  return c.json(bindingCodeOut(await generateBindingCode(db, { venueCoachId: id, createdByAdminId: user.id })));
});

admin.post('/venue-coaches/:id/unbind', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const v = await db.first('SELECT id, line_user_id FROM venue_rental_coaches WHERE id = ?', pathId(c, 'id'));
  if (!v) fail(404, '找不到場租教練');
  if (v.line_user_id) {
    await db.run(`UPDATE venue_rental_coaches SET line_user_id = NULL, updated_at = ${NOW_SQL} WHERE id = ?`, v.id);
    await releaseMenu(c.get('db'), c.env, v.line_user_id);
  }
  return c.json({ status: 'success' });
});

// ---------- 營收 ----------
admin.get('/revenue/page', async (c) => {
  const user = await requireRole(c, 'manager');
  const db = c.get('db');
  const today = taipeiToday();
  const ty = Number(today.slice(0, 4)); const tm = Number(today.slice(5, 7));
  let year = queryParam(c, 'year', 'int', null); let month = queryParam(c, 'month', 'int', null);
  const ym = c.req.query('ym');
  if (ym && /^\d{4}-\d{2}$/.test(ym)) { year = Number(ym.slice(0, 4)); month = Number(ym.slice(5)); }
  if (!year || !month || month < 1 || month > 12 || year > ty || (year === ty && month > tm)) { year = ty; month = tm; }
  const isCurrent = year === ty && month === tm;
  const prevYm = month === 1 ? [year - 1, 12] : [year, month - 1];
  const nextYm = isCurrent ? null : (month === 12 ? [year + 1, 1] : [year, month + 1]);
  const tab = c.req.query('tab') ?? 'today';
  const [performance, coachRows, daily, monthly, todayEntries, monthEntries, itemsJs, payments] = await Promise.all([
    coachClassCounts(db, year, month), db.all("SELECT id, name FROM members WHERE role = 'coach'"), dailySummary(db, today), monthlySummary(db, year, month),
    db.all(`SELECT r.*, ${CONTRACT_LABEL_SQL} FROM revenue_details r WHERE entry_date = ? ORDER BY id DESC`, today), monthlyEntries(db, year, month), itemsJson(db), paymentMethodSuggestions(db),
  ]);
  const coachNames = new Map(coachRows.map((m) => [m.id, m.name]));
  return render(c, 'admin/revenue.html', {
    current_user: user, active: 'revenue', today, year, month, ym_value: `${pad(year, 4)}-${pad(month)}`,
    month_label: `${year - 1911} 年 ${month} 月`, is_current_month: isCurrent, prev_ym: prevYm, next_ym: nextYm,
    initial_tab: tab === 'month' || !isCurrent ? 'month' : 'today',
    daily, monthly,
    coach_performance: performance.map((r) => ({ coach_name: coachNames.get(r.coach_id) ?? '未知', strength_count: r.strength_count, pilates_count: r.pilates_count })),
    today_entries: todayEntries, month_entries: monthEntries, category_labels: CATEGORY_LABELS,
    items_by_category_json: itemsJs, payment_method_suggestions: payments,
  });
});
// 刪除營收：店長以上。現金收款的那天如果已經交班結帳，刪了會讓對帳對不上，所以擋下
// 事後把收款掛到合約（先收款、後建合約的情況），或改掛／取消。只改歸屬，不動金額，所以不受日結限制。
admin.post('/revenue/:id/contract', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const p = parseBody(await readJson(c), { contract_id: 'int?', payment_kind: 'str?' });
  const r = await db.first('SELECT * FROM revenue_details WHERE id = ?', pathId(c, 'id'));
  if (!r) fail(404, '找不到這筆收款');
  if (p.contract_id != null && !await db.first('SELECT id FROM contracts WHERE id = ?', p.contract_id)) fail(400, '合約不存在');
  if (p.payment_kind != null && !(p.payment_kind in PAYMENT_KIND_LABELS)) fail(400, '收款類型不正確');
  await db.run('UPDATE revenue_details SET contract_id = ?, payment_kind = ? WHERE id = ?', p.contract_id ?? null, p.payment_kind ?? r.payment_kind, r.id);
  return c.json({ status: 'ok' });
});

// 合約頁「掛上收款」：還沒掛合約的收款（教練課／服務／自訂），這份合約學員名字對得上的排最前面
admin.get('/contracts/:id/unlinked-revenue', async (c) => {
  await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const id = pathId(c, 'id');
  const names = ((await membersForContracts(db, [id])).get(id) ?? []).map((m) => m.name);
  const rows = await db.all("SELECT * FROM revenue_details WHERE contract_id IS NULL AND item_category IN ('coaching', 'service', 'custom') ORDER BY entry_date DESC, id DESC LIMIT 120");
  const out = rows.map((r) => ({ id: r.id, entry_date: r.entry_date, item_name: r.item_name, customer_name: r.customer_name, amount: Number(r.amount), payment_method: r.payment_method, payment_kind: r.payment_kind, match: names.includes(r.customer_name) }));
  return c.json(out.sort((a, b) => Number(b.match) - Number(a.match)));
});

admin.post('/revenue/:id/delete', async (c) => {
  await requireRole(c, 'manager');
  const db = c.get('db');
  const r = await db.first('SELECT * FROM revenue_details WHERE id = ?', pathId(c, 'id'));
  if (!r) fail(404, '找不到這筆收款');
  if (/現金/.test(r.payment_method) && await db.first('SELECT 1 FROM cash_closings WHERE business_date = ? LIMIT 1', r.entry_date)) {
    fail(400, `${r.entry_date} 的現金已經交班結帳，這筆現金收款不能刪除；請改登記一筆負數金額沖銷`);
  }
  await db.run('DELETE FROM revenue_details WHERE id = ?', r.id);
  return c.json({ status: 'deleted' });
});
admin.post('/revenue', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), {
    entry_date: 'date', item_category: 'str', item_name: 'str', payment_method: 'str', amount: 'float',
    coach_id: 'int?', content: 'str?', contract_id: 'int?', remittance_last5: 'str?', customer_name: 'str?', payment_kind: ['str', 'full'],
  });
  if (!(p.payment_kind in PAYMENT_KIND_LABELS)) fail(400, '收款類型不正確');
  if (p.contract_id != null && !await c.get('db').first('SELECT id FROM contracts WHERE id = ?', p.contract_id)) fail(400, '合約不存在');
  const last5 = String(p.remittance_last5 ?? '').trim();
  if (last5 && !/^\d{5}$/.test(last5)) fail(422, [{ type: 'value_error', loc: ['body', 'remittance_last5'], msg: 'Value error, 匯款末五碼必須是 5 位數字' }]);
  const db = c.get('db');
  const customer = String(p.customer_name ?? '').trim();
  if (p.item_category === 'membership' && membershipMonths(p.item_name) && !customer) fail(400, '登記單月／半年／年繳會籍時請填客人姓名，系統會自動延長他的會籍');
  try {
    // 會籍：先處理會員（同名多人等問題會在寫營收前就擋下）
    let membership = null;
    if (p.item_category === 'membership') {
      try { membership = await applyMembershipPurchase(db, { customerName: customer, itemName: p.item_name, entryDate: p.entry_date, nextMemberNo }); } catch (e) { fail(400, e.message); }
    }
    const savedName = membership ? membership.name : (customer.replace(/\s*[（(]UF\d+[)）]$/, '') || null);
    const r = await createRevenueEntry(db, { ...p, customer_name: savedName, remittance_last5: last5 || null, entered_by_id: user.id });
    return c.json({ ...revenueOut(r), membership });
  } catch (error) {
    if (/CHECK constraint failed/.test(error.message)) fail(500, 'Internal Server Error');
    if (/FOREIGN KEY constraint failed/.test(error.message)) fail(400, '教練或合約不存在');
    throw error;
  }
});
admin.get('/revenue/daily-summary', async (c) => {
  await requireRole(c, 'manager');
  const d = c.req.query('date');
  if (d === undefined) fail(422, [{ type: 'missing', loc: ['query', 'date'], msg: 'Field required', input: null }]);
  if (!isDate(d)) fail(500, 'Internal Server Error');
  return c.json(await dailySummary(c.get('db'), d));
});
admin.get('/revenue/monthly-summary', async (c) => {
  await requireRole(c, 'manager');
  const year = queryParam(c, 'year', 'int'); const month = queryParam(c, 'month', 'int');
  if (year === null || month === null) fail(422, [['year', year], ['month', month]].filter(([, v]) => v === null).map(([k]) => ({ type: 'missing', loc: ['query', k], msg: 'Field required', input: null })));
  if (month < 1 || month > 12) fail(500, 'Internal Server Error');
  return c.json(await monthlySummary(c.get('db'), year, month));
});
admin.get('/revenue/coach-performance', async (c) => {
  await requireRole(c, 'manager');
  const year = queryParam(c, 'year', 'int'); const month = queryParam(c, 'month', 'int');
  if (year === null || month === null) fail(422, [['year', year], ['month', month]].filter(([, v]) => v === null).map(([k]) => ({ type: 'missing', loc: ['query', k], msg: 'Field required', input: null })));
  if (month < 1 || month > 12) fail(500, 'Internal Server Error');
  return c.json(await coachClassCounts(c.get('db'), year, month));
});

// ---------- 品項設定 ----------
admin.get('/settings/items/page', async (c) => {
  const user = await requireRole(c, 'manager');
  return render(c, 'admin/settings_items.html', { current_user: user, active: 'settings', items: await listActiveItems(c.get('db')), category_labels: CATEGORY_LABELS });
});
admin.post('/settings/items', async (c) => {
  await requireRole(c, 'manager');
  const p = parseBody(await readJson(c), { item_category: 'str', item_name: 'str', default_price: 'float?' });
  if (!ITEM_CATEGORIES.includes(p.item_category)) fail(400, 'item_category 不合法');
  return c.json(itemOut(await c.get('db').first('INSERT INTO item_catalog_entries (item_category, item_name, default_price) VALUES (?, ?, ?) RETURNING *', p.item_category, p.item_name, p.default_price === null ? null : money(p.default_price))));
});
admin.post('/settings/items/:id', async (c) => {
  await requireRole(c, 'manager');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { item_name: 'str?', default_price: 'float?' });
  const db = c.get('db');
  const cur = await db.first('SELECT * FROM item_catalog_entries WHERE id = ?', id);
  if (!cur) fail(404, '找不到這個品項');
  const row = await db.first(`UPDATE item_catalog_entries SET item_name = ?, default_price = ?, updated_at = ${NOW_SQL} WHERE id = ? RETURNING *`,
    p.item_name ?? cur.item_name, p.default_price === null ? null : money(p.default_price), id);
  return c.json(itemOut(row));
});
admin.post('/settings/items/:id/deactivate', async (c) => {
  await requireRole(c, 'manager');
  const meta = await c.get('db').run(`UPDATE item_catalog_entries SET is_active = 0, updated_at = ${NOW_SQL} WHERE id = ?`, pathId(c, 'id'));
  if (!meta.changes) fail(404, '找不到這個品項');
  return c.json({ status: 'success' });
});

// ---------- 現金對帳 ----------
const isManagerRole = (u) => ['manager', 'super_admin'].includes(u.role);

admin.get('/cash/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const today = taipeiToday();
  const isManager = isManagerRole(user);
  const [dayStatus, movements, counterparties, cashFloat, users, overview] = await Promise.all([
    cash.dayStatus(db, today), cash.movementsForDate(db, today), cash.counterpartySuggestions(db), cash.getCashFloat(db), cash.usernames(db),
    isManager ? cash.overview(db, addDays(today, -29), today) : null,
  ]);
  return render(c, 'admin/cash.html', {
    current_user: user, active: 'cash', is_manager: isManager, today, current_shift: cash.currentShift(),
    day_status: dayStatus, today_movements: movements, counterparty_suggestions: counterparties, cash_float: cashFloat,
    denominations: cash.DENOMINATIONS, users, overview,
  });
});
admin.post('/cash/closings', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), { business_date: 'date', shift: 'str', denominations: ['dict', () => ({})], collected_amount: ['float', 0], note: 'str?' });
  for (const [k, v] of Object.entries(p.denominations)) {
    if (!(typeof v === 'number' && Number.isInteger(v)) && !(typeof v === 'string' && /^\s*-?\d+\s*$/.test(v))) fail(422, [{ type: 'int_parsing', loc: ['body', 'denominations', k], msg: 'Input should be a valid integer' }]);
  }
  const closing = await cash.createClosing(c.get('db'), { businessDate: p.business_date, shift: p.shift, denominations: p.denominations, collectedAmount: p.collected_amount, note: p.note, closedById: user.id });
  return c.json({ id: closing.id });
});
admin.get('/cash/closings/:id/page', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const db = c.get('db');
  const closing = await db.first('SELECT * FROM cash_closings WHERE id = ?', pathId(c, 'id'));
  if (!closing) fail(404, '找不到這筆結帳');
  const isManager = isManagerRole(user);
  if (!isManager && closing.closed_by_id !== user.id) fail(403, '沒有權限');
  closing.denominations = JSON.parse(closing.denominations || '{}');
  const rows = Object.entries(closing.denominations).map(([d, n]) => [Number(d), n]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  return render(c, 'admin/cash_closing.html', {
    current_user: user, active: 'cash', is_manager: isManager, closing, status: cash.varianceStatus(closing),
    detail: await cash.closingDetail(db, closing), denomination_rows: rows, users: await cash.usernames(db),
    can_add_note: isManager || (closing.closed_by_id === user.id && !closing.note),
  });
});
admin.post('/cash/closings/:id/note', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { note: 'str' });
  await cash.setNote(c.get('db'), id, user, p.note);
  return c.json({ ok: true });
});
admin.post('/cash/closings/:id/review', async (c) => {
  const user = await requireRole(c, 'manager');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { note: 'str?' });
  await cash.reviewClosing(c.get('db'), id, user.id, p.note);
  return c.json({ ok: true });
});
admin.post('/cash/closings/:id/void', async (c) => {
  const user = await requireRole(c, 'manager');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { reason: 'str' });
  await cash.voidClosing(c.get('db'), id, user.id, p.reason);
  return c.json({ ok: true });
});
admin.post('/cash/movements', async (c) => {
  const user = await requireRole(c, ...FRONT_DESK);
  const p = parseBody(await readJson(c), { entry_date: 'date', movement_type: 'str', amount: 'float', counterparty: 'str?', description: 'str' });
  const m = await cash.createMovement(c.get('db'), { entryDate: p.entry_date, movementType: p.movement_type, amount: p.amount, counterparty: p.counterparty, description: p.description, enteredById: user.id });
  return c.json({ id: m.id });
});
admin.post('/cash/movements/:id/void', async (c) => {
  const user = await requireRole(c, 'manager');
  const id = pathId(c, 'id');
  const p = parseBody(await readJson(c), { reason: 'str' });
  await cash.voidMovement(c.get('db'), id, user.id, p.reason);
  return c.json({ ok: true });
});
admin.post('/cash/settings/float', async (c) => {
  await requireRole(c, 'manager');
  const p = parseBody(await readJson(c), { amount: 'float' });
  return c.json({ cash_float: await cash.setCashFloat(c.get('db'), p.amount) });
});

// ---------- 匯入舊資料 ----------
admin.get('/legacy-import/page', async (c) => {
  const user = await requireRole(c, 'super_admin');
  const db = c.get('db');
  const current = {
    members: Number(await db.value('SELECT count(id) FROM members')),
    contracts: Number(await db.value('SELECT count(id) FROM contracts')),
    revenue: Number(await db.value('SELECT count(id) FROM revenue_details')),
    imported: (await db.all('SELECT DISTINCT import_batch FROM members WHERE import_batch IS NOT NULL ORDER BY import_batch')).map((r) => r.import_batch),
  };
  return render(c, 'admin/legacy_import.html', { current_user: user, active: 'legacy-import', current, today: taipeiToday() });
});
admin.post('/legacy-import', async (c) => {
  await requireRole(c, 'super_admin');
  const form = await c.req.parseBody();
  const file = form.bundle;
  if (!file || typeof file === 'string') fail(422, [{ type: 'missing', loc: ['body', 'bundle'], msg: 'Field required' }]);
  let bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail(400, '檔案不是匯入用的 JSON'); }
  const commit = (form.mode ?? 'dryrun') === 'commit';
  if (commit && String(form.confirm ?? '').trim() !== '匯入') fail(400, '正式匯入前請在確認欄輸入「匯入」兩個字');
  const p = taipeiParts(nowMs());
  const batch = `legacy-${p.year}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}`;
  const clear = /^(true|1|on|yes)$/i.test(String(form.clear_existing ?? 'false'));
  const report = await runImport(c.get('db'), data, { batch, clearExisting: clear, commit });
  report.issue_samples = (data.issues ?? []).slice(0, 300);
  return c.json(report);
});

// 補上新資料：比對在瀏覽器做（app/static/legacy-sync.mjs），這裡只給現況、只收差異
admin.get('/legacy-sync/snapshot/:part', async (c) => {
  await requireRole(c, 'super_admin');
  const since = c.req.query('since');
  const body = await snapshot(c.get('db'), c.req.param('part'), { after: Number(c.req.query('after')) || 0, ...(isDate(since) ? { since } : {}) });
  return c.body(body, 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
});
admin.post('/legacy-sync', async (c) => {
  const user = await requireRole(c, 'super_admin');
  const p = taipeiParts(nowMs());
  return c.json(await applyPlan(c.get('db'), await readJson(c), { batch: `sync-${p.year}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}`, adminId: user.id }));
});

// 原本的錯誤處理：HttpError → {"detail": …}；303 轉回登入頁
export function errorResponse(error) {
  if (error instanceof HttpError) {
    return new Response(JSON.stringify({ detail: error.detail }), { status: error.status, headers: { 'content-type': 'application/json', ...error.headers } });
  }
  return null;
}

export { fromCents };
