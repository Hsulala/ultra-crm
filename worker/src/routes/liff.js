// LIFF API（對應 app/routers/liff_api/*.py）與 LINE webhook、內部排程端點。
import { Hono } from 'hono';
import { currentMember, currentVenueCoach, lineUserId, requireMemberRole } from '../lib/auth.js';
import { HttpError, fail, parseBody, queryParam, readJson } from '../lib/http.js';
import { replyMessages, verifySignature } from '../lib/line.js';
import { CONTACT_KEYWORD, contactFlex } from '../lib/contact.js';
import { taipeiToday } from '../lib/time.js';
import { bookNextWeek, bookingOut, cancelBooking, checkNotStarted, rescheduleBooking, bookingsForCoach, contractUnitCount, createRecurringBookings, venueBookingOut } from '../services/bookings.js';
import { availableSlots, getPattern, monthAvailability, setPattern } from '../services/availability.js';
import { activeContractsForCoach, contractsForMember, membersForContract, membersForContracts } from '../services/contracts.js';
import { cardToken, membershipActive, visitSummary } from '../services/checkins.js';
import { currentLeave } from '../services/leaves.js';
import { FIELDS, checkImage, cleanValues, coachPickList, coachSettings, createRecord, extractFromImage, isPickableMember, previousRecord, recordById, recordsOfMember } from '../services/inbody.js';
import { fileLinks } from './inbody.js';
import { sessionsOfContract, setSignin, signinList, venueTicketSummary } from '../services/signin.js';
import { coachStudents, isCoachStudent, linkProfileToMember, profileOf, profileOut, registerProfile, trialsForProfile } from '../services/profiles.js';
import { bookGym, bookPilates, cancelOwn, venueBookingsOf, venueContracts, venueSlots } from '../services/venueBooking.js';
import { MEMBER_KIND_SQL, bindingCodeOut, expireStaleCodes, generateBindingCode, memberKind, publishedSchedule, redeemBindingCode, scheduleOut, submitUnavailability } from '../services/people.js';

export const liff = new Hono();

liff.post('/binding/redeem', async (c) => {
  const p = parseBody(await readJson(c), { code: 'str' });
  const lineId = await lineUserId(c);
  const { target } = await redeemBindingCode(c.get('db'), c.env, { code: p.code, lineUserId: lineId });
  return c.json({ status: 'success', role: target.role || 'venue_coach', name: target.name });
});

// LINE 自助登記（訪客）：姓名＋手機。只建立「這個 LINE 帳號自稱是誰」，不會連到會員；會員身分由櫃檯核對
liff.post('/profile/register', async (c) => {
  const p = parseBody(await readJson(c), { name: 'str', phone: 'str', display_name: 'str?', picture_url: 'str?', member_hint: 'str?' });
  const profile = await registerProfile(c.get('db'), { lineUserId: await lineUserId(c), name: p.name, phone: p.phone, displayName: p.display_name, pictureUrl: p.picture_url, memberHint: p.member_hint });
  return c.json({ status: 'success', ...profileOut(profile) });
});

// 教練：幫自己的學員綁定。名單只含「有跟自己簽合約、還沒綁 LINE」的學員
liff.get('/coach/students', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  return c.json(await coachStudents(c.get('db'), coach.id));
});
liff.post('/coach/students/:id/binding-code', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || !await isCoachStudent(db, coach.id, id)) fail(403, '只能幫自己的學員綁定');
  if ((await db.first('SELECT line_user_id FROM members WHERE id = ?', id))?.line_user_id) fail(400, '這位學員已經綁定 LINE');
  return c.json(bindingCodeOut(await generateBindingCode(db, { memberId: id, createdByMemberId: coach.id })));
});
liff.post('/coach/students/:id/link', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const p = parseBody(await readJson(c), { profile_id: 'int' });
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) fail(404, '找不到這位學員');
  // 登記姓名必須跟學員同名，教練才能連結（避免用別人的登記亂連）
  const profile = await c.get('db').first('SELECT name FROM line_profiles WHERE id = ?', p.profile_id);
  const student = await c.get('db').first('SELECT name FROM members WHERE id = ?', id);
  if (!profile || !student || profile.name.replace(/\s+/g, '').toLowerCase() !== student.name.replace(/\s+/g, '').toLowerCase()) fail(400, '登記姓名與學員不符');
  await linkProfileToMember(c.get('db'), c.env, { profileId: p.profile_id, memberId: id, by: { coachId: coach.id } });
  return c.json({ status: 'success' });
});

liff.get('/contracts/mine', async (c) => {
  const member = await requireMemberRole(c, 'student');
  const db = c.get('db');
  const out = [];
  for (const x of await contractsForMember(db, member.id)) {
    let coachName;
    if (x.coach_id != null) coachName = (await db.first('SELECT name FROM members WHERE id = ?', x.coach_id))?.name ?? '未知教練';
    else { const v = await db.first('SELECT name FROM venue_rental_coaches WHERE id = ?', x.venue_coach_id); coachName = v ? `${v.name}（場租）` : '未知教練'; }
    const members = await membersForContract(db, x.id);
    out.push({
      id: x.id, contract_no: x.contract_no, coach_id: x.coach_id, venue_coach_id: x.venue_coach_id, coach_name: coachName, course_type: x.course_type, purchase_date: x.purchase_date,
      total_sessions: x.total_sessions, used_sessions: x.used_sessions, remaining_sessions: x.total_sessions - x.used_sessions, expiry_date: x.expiry_date,
      status: x.status, is_shared: members.length > 1, shared_with_names: members.filter((m) => m.id !== member.id).map((m) => m.name),
    });
  }
  return c.json(out);
});

// 某份合約的上課日期（歷年，新的在上）。只有這份合約的學員查得到
liff.get('/contracts/:id/sessions', async (c) => {
  const member = await requireMemberRole(c, 'student');
  const id = Number(c.req.param('id'));
  const mine = Number.isInteger(id) ? await c.get('db').first('SELECT 1 AS ok FROM contract_members WHERE contract_id = ? AND member_id = ?', id, member.id) : null;
  if (!mine) fail(404, '找不到這份合約');
  return c.json(await sessionsOfContract(c.get('db'), id));
});

liff.get('/class-records/active-contracts', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  // 只列還有剩餘堂數的合約；學員一次查回（匯入的舊資料一位教練有數百份合約，逐份查會超過 Cloudflare 每次請求的查詢上限）
  const rows = (await activeContractsForCoach(db, coach.id)).filter((x) => x.total_sessions > x.used_sessions);
  const members = await membersForContracts(db, rows.map((x) => x.id));
  rows.sort((a, b) => (b.purchase_date || '').localeCompare(a.purchase_date || '') || b.id - a.id);
  // 約課頁用：已經約了但還沒上的堂數（避免約超過剩餘堂數）、這位教練最近一次幫這份合約約的上課日（排「最近約過」）
  const stats = new Map((await db.all("SELECT contract_id, sum(CASE WHEN status = 'booked' AND slot_date >= ?1 THEN 1 ELSE 0 END) AS upcoming, max(slot_date) AS last_date FROM bookings WHERE coach_id = ?2 AND status <> 'cancelled' GROUP BY contract_id", taipeiToday(), coach.id)).map((r) => [r.contract_id, r]));
  return c.json(rows.map((x) => ({
    contract_id: x.id, contract_no: x.contract_no, course_type: x.course_type, status: x.status, purchase_date: x.purchase_date,
    student_names: (members.get(x.id) ?? []).map((m) => m.name), remaining_sessions: x.total_sessions - x.used_sessions,
    upcoming_booked: Number(stats.get(x.id)?.upcoming ?? 0), last_booked_date: stats.get(x.id)?.last_date ?? null,
  })));
});

// 教練簽到：今天我的學生。簽到自動扣 1 堂、未到不扣、點錯可以改回去；不限時間
liff.get('/signin/today', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const today = taipeiToday();
  return c.json({ date: today, coach_name: coach.name, items: await signinList(c.get('db'), coach.id, today) });
});
liff.post('/signin/:id', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const p = parseBody(await readJson(c), { status: 'str' });
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) fail(404, '找不到這筆預約');
  return c.json(await setSignin(c.get('db'), { coachId: coach.id, bookingId: id, status: p.status }));
});

// 會員卡：櫃台用眼睛看（畫面有即時時鐘與動畫，截圖會看得出來）
liff.get('/membership-card', async (c) => {
  const member = await requireMemberRole(c, 'student');
  const today = taipeiToday();
  const until = member.membership_active_until;
  const visits = await visitSummary(c.get('db'), member.id, today);
  // 場租學生沒有會籍，卡上顯示票券剩餘張數（入場時由櫃檯掃卡扣票）
  const venue = (await memberKind(c.get('db'), member.id)) === 'venue_student';
  const tickets = venue ? await venueTicketSummary(c.get('db'), member.id, today) : null;
  // 請假中：卡上顯示請假期間（會籍迄日已經順延過了）
  const leave = venue ? null : await currentLeave(c.get('db'), member.id, today);
  return c.json({
    name: member.name, member_no: member.member_no, card_no: member.membership_card_no ?? null,
    start: member.membership_start_date ?? null, until: until ?? null, today,
    active: venue ? tickets.remaining > 0 : membershipActive(member, today),
    venue, ticket_remaining: tickets ? tickets.remaining : null,
    last_visit: visits.last_visit, checked_in_today: visits.checked_in_today, month_visits: visits.month_visits,
    leave: leave ? { start_date: leave.start_date, end_date: leave.end_date, days: leave.extended_days } : null,
  });
});

// 會員卡上的 QR（短效簽章，畫面每 30 秒換一次；櫃台掃到就記進館）。會籍沒效的不發。
liff.get('/membership-card/qr', async (c) => {
  const member = await requireMemberRole(c, 'student');
  const venue = (await memberKind(c.get('db'), member.id)) === 'venue_student';
  // 場租學生永遠發 QR（有沒有票由櫃檯掃的時候判斷、標紅）；一般會員要會籍有效才發
  if (!venue && !membershipActive(member, taipeiToday())) return c.json({ token: null });
  return c.json({ token: await cardToken(c.env, member.id), refresh_seconds: 30 });
});

// InBody：學員只能看自己的
liff.get('/inbody/mine', async (c) => {
  const member = await requireMemberRole(c, 'student');
  return c.json(await recordsOfMember(c.get('db'), member.id));
});
// 教練在 LINE 上傳 InBody（只能新增；刪除只有店長在後台）
liff.get('/inbody/coach/students', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  return c.json(await coachPickList(c.get('db'), await coachSettings(c.get('db'), c.env), coach.id, (c.req.query('q') ?? '').trim()));
});
liff.post('/inbody/coach/extract', async (c) => {
  await requireMemberRole(c, 'coach');
  const p = parseBody(await readJson(c), { image_base64: 'str' });
  return c.json(await extractFromImage(c.env, checkImage(p.image_base64, { required: true }).base64));
});
liff.post('/inbody/coach/records', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  const schema = { member_id: 'int', measured_on: 'date', note: 'str?', image_base64: 'str?' };
  for (const f of FIELDS) schema[f.key] = 'float?';
  const p = parseBody(await readJson(c), schema);
  if (!await isPickableMember(db, p.member_id)) fail(404, '找不到這位學員／會員');
  const mine = await isCoachStudent(db, coach.id, p.member_id);
  const settings = await coachSettings(db, c.env);
  if (!mine && settings.scope === 'mine') fail(403, '只能幫自己的學員上傳');
  const image = checkImage(p.image_base64);
  const id = await createRecord(db, { memberId: p.member_id, measuredOn: p.measured_on, values: cleanValues(p, { strict: true }), note: p.note, image, byMemberId: coach.id });
  const previous = mine || settings.history === 'all' ? await previousRecord(db, p.member_id, p.measured_on, id) : null;
  const member = await db.first('SELECT name, member_no, line_user_id FROM members WHERE id = ?', p.member_id);
  return c.json({ status: 'success', id, member: { name: member.name, member_no: member.member_no, bound: !!member.line_user_id }, mine, record: await recordById(db, id), previous });
});
liff.post('/inbody/:id/links', async (c) => {
  const member = await requireMemberRole(c, 'student');
  const id = Number(c.req.param('id'));
  const rec = Number.isInteger(id) ? await c.get('db').first('SELECT member_id, has_image FROM inbody_records WHERE id = ?', id) : null;
  if (!rec || rec.member_id !== member.id) fail(404, '找不到這筆紀錄');
  if (!rec.has_image) fail(404, '這筆紀錄沒有照片');
  return c.json(await fileLinks(c.env, id));
});

// 目前登入的 LINE 帳號綁到誰（綁定頁、教練預約頁用）
liff.get('/me', async (c) => {
  const lineId = await lineUserId(c);
  const db = c.get('db');
  const m = await db.first(`SELECT m.id, m.name, m.role, m.membership_active_until, (${MEMBER_KIND_SQL}) AS kind FROM members m WHERE m.line_user_id = ? AND m.is_active = 1 LIMIT 1`, lineId);
  if (m) return c.json({ bound: true, kind: m.kind, id: m.id, name: m.name, role: m.role, membership_active_until: m.membership_active_until ?? null });
  const v = await db.first('SELECT id, name FROM venue_rental_coaches WHERE line_user_id = ? AND is_active = 1 LIMIT 1', lineId);
  if (v) return c.json({ bound: true, kind: 'venue_coach', id: v.id, name: v.name, role: 'venue_coach' });
  const profile = await profileOf(db, lineId);
  return c.json({ bound: false, profile: profile ? profileOut(profile) : null });
});

liff.get('/bookings/mine', async (c) => {
  const lineId = await lineUserId(c);
  const db = c.get('db');
  const member = await db.first('SELECT * FROM members WHERE line_user_id = ? AND is_active = 1 LIMIT 1', lineId);
  if (member?.role === 'coach') {
    const rows = await bookingsForCoach(db, member.id);
    const members = await membersForContracts(db, [...new Set(rows.map((b) => b.contract_id))]);
    const trials = await db.all("SELECT * FROM trial_bookings WHERE coach_id = ? AND status = 'booked' ORDER BY slot_date, slot_start_time", member.id);
    // 合約預約＋體驗課，依日期時間排序；student_names / kind 給「我的預約」頁顯示
    const out = [
      ...rows.map((b) => ({ ...bookingOut(b), kind: 'booking', student_names: (members.get(b.contract_id) ?? []).map((m) => m.name) })),
      ...trials.map((t) => ({ id: t.id, coach_id: t.coach_id, contract_id: null, slot_date: t.slot_date, slot_start_time: t.slot_start_time, area: t.area, status: t.status, kind: 'trial', student_names: [t.customer_name] })),
    ].sort((a, b) => (a.slot_date + a.slot_start_time).localeCompare(b.slot_date + b.slot_start_time));
    return c.json(out);
  }
  // 學員／會員：自己合約的預約；加上自助登記時留的手機＋姓名對得上的體驗課。訪客（還沒連到會員）只有體驗課
  const profile = await profileOf(db, lineId);
  if (!member && !profile) throw new HttpError(403, '尚未綁定或登記，請先到「會員綁定」頁完成');
  const today = taipeiToday();
  const coachNames = new Map((await db.all("SELECT id, name FROM members WHERE role = 'coach'")).map((m) => [m.id, m.name]));
  const own = member ? await db.all(`SELECT b.* FROM bookings b JOIN contract_members cm ON cm.contract_id = b.contract_id WHERE cm.member_id = ? AND b.status = 'booked' AND b.slot_date >= ? ORDER BY b.slot_date, b.slot_start_time`, member.id, today) : [];
  const trials = profile ? await trialsForProfile(db, profile, today) : [];
  return c.json([
    ...own.map((b) => ({ ...bookingOut(b), kind: 'booking', coach_name: coachNames.get(b.coach_id) ?? null, student_names: [member.name] })),
    ...trials.map((t) => ({ id: t.id, coach_id: t.coach_id, contract_id: null, slot_date: t.slot_date, slot_start_time: t.slot_start_time, area: t.area, status: t.status, kind: 'trial', coach_name: t.coach_name ?? null, student_names: [t.customer_name] })),
  ].sort((a, b) => (a.slot_date + a.slot_start_time).localeCompare(b.slot_date + b.slot_start_time)));
});

// 學員自己約（目前沒有這個畫面，先把規則擋好）：自己的合約、合約上的教練、教練有空的時段，一次一堂
async function checkStudentBooking(db, member, p) {
  const k = await db.first('SELECT c.coach_id, c.course_type FROM contracts c JOIN contract_members cm ON cm.contract_id = c.id WHERE c.id = ? AND cm.member_id = ?', p.contract_id, member.id);
  if (!k) fail(403, '這不是您的合約，無法約課');
  if (k.coach_id !== p.coach_id || k.course_type !== p.area) fail(400, '教練或課程類型跟合約不符');
  if (p.repeat_weeks > 1) fail(400, '一次只能約一堂');
  checkNotStarted(p.slot_date, p.slot_start_time);
  const units = p.area === 'pilates' ? await contractUnitCount(db, p.contract_id) : 1;
  const { slots } = await availableSlots(db, { coachId: p.coach_id, date: p.slot_date, area: p.area, units });
  if (!slots.some((t) => `${t}:00` === p.slot_start_time)) fail(400, '教練這個時段沒有空，請換一個時段');
}

// allow_over：約超過剩餘堂數時先回 409 問一次，教練確認後才帶 true 重送（學員不行）
liff.post('/bookings', async (c) => {
  const member = await currentMember(c);
  const db = c.get('db');
  const p = parseBody(await readJson(c), { coach_id: 'int', contract_id: 'int', slot_date: 'date', slot_start_time: 'time', area: 'str', repeat_weeks: ['int', 1], allow_over: ['bool', false] });
  const isCoach = member.role === 'coach';
  if (isCoach && p.coach_id !== member.id) fail(403, '只能約自己的課');
  if (!isCoach) await checkStudentBooking(db, member, p);
  const { created, conflicts } = await createRecurringBookings(db, { weeks: p.repeat_weeks, contractId: p.contract_id, slotDate: p.slot_date, slotTime: p.slot_start_time, area: p.area, createdById: member.id, coachId: p.coach_id, over: !isCoach ? 'block' : p.allow_over ? 'allow' : 'ask' });
  // 單次約課維持原本的回傳格式；重複約課多附 created（建好的每一週）與 conflicts（撞到的日期與原因）
  return c.json(p.repeat_weeks > 1 ? { ...bookingOut(created[0]), created: created.map(bookingOut), conflicts } : bookingOut(created[0]));
});

// 約課時只列有空的時段（沒被占用；皮拉提斯名額夠；跟班表無關）
liff.get('/bookings/available-slots', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  const date = queryParam(c, 'date', 'date');
  if (date === null) fail(422, [{ type: 'missing', loc: ['query', 'date'], msg: 'Field required', input: null }]);
  const contractId = queryParam(c, 'contract_id', 'int', null);
  const contract = contractId ? await db.first('SELECT id, course_type FROM contracts WHERE id = ?', contractId) : null;
  const area = queryParam(c, 'area', 'str', null) ?? contract?.course_type ?? 'strength';
  const units = contract && area === 'pilates' ? await contractUnitCount(db, contract.id) : 1;
  return c.json(await availableSlots(db, { coachId: coach.id, date, area, units }));
});

// 簽到後「約下一堂」：同一位學生、下週同一時段
liff.post('/bookings/:id/next', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) fail(404, '找不到這筆預約');
  const p = parseBody((await readJson(c)) ?? {}, { allow_over: ['bool', false] });
  const { booking, already } = await bookNextWeek(c.get('db'), { bookingId: id, coachId: coach.id, createdById: coach.id, over: p.allow_over ? 'allow' : 'ask' });
  return c.json({ ...bookingOut(booking), already });
});

// 教練在 LINE 取消自己的預約（還沒簽到的才行；簽到過的請先改回「未簽」）
liff.post('/bookings/:id/cancel', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  const id = Number(c.req.param('id'));
  const b = Number.isInteger(id) ? await db.first('SELECT * FROM bookings WHERE id = ?', id) : null;
  if (!b) fail(404, '找不到這筆預約');
  if (b.coach_id !== coach.id) fail(403, '只能取消自己的預約');
  return c.json(bookingOut(await cancelBooking(db, id)));
});

// 改期：同一位學員、同一位教練、換日期或時段。新時段約得成才取消舊的，約不成舊的原封不動
liff.post('/bookings/:id/reschedule', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const p = parseBody(await readJson(c), { slot_date: 'date', slot_start_time: 'time' });
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) fail(404, '找不到這筆預約');
  return c.json(bookingOut(await rescheduleBooking(c.get('db'), { bookingId: id, coachId: coach.id, slotDate: p.slot_date, slotTime: p.slot_start_time, createdById: coach.id })));
});

liff.post('/schedule/unavailability', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const body = await readJson(c);
  const head = parseBody(body, { target_month: 'date' });
  if (!Array.isArray(body?.entries)) fail(422, [{ type: 'list_type', loc: ['body', 'entries'], msg: 'Input should be a valid list' }]);
  const entries = body.entries.map((e, i) => {
    try { return parseBody(e, { unavailable_date: 'date', shift: 'str', note: 'str?' }); } catch (error) {
      if (Array.isArray(error.detail)) error.detail = error.detail.map((d) => ({ ...d, loc: ['body', 'entries', i, ...d.loc.slice(1)] }));
      throw error;
    }
  });
  const count = await submitUnavailability(c.get('db'), { coachId: coach.id, targetMonth: head.target_month, entries });
  return c.json({ status: 'success', count });
});

// 教練排班頁：固定班型、這個月的例外、這個月每天可上的班、店長發布的班表（含教練姓名）
liff.get('/schedule/mine', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const db = c.get('db');
  const year = queryParam(c, 'year', 'int'); const month = queryParam(c, 'month', 'int');
  if (year === null || month === null) fail(422, [['year', year], ['month', month]].filter(([, v]) => v === null).map(([k]) => ({ type: 'missing', loc: ['query', k], msg: 'Field required', input: null })));
  if (month < 1 || month > 12) fail(422, [{ type: 'value_error', loc: ['query', 'month'], msg: 'month 必須是 1～12' }]);
  const avail = await monthAvailability(db, coach.id, year, month);
  const names = new Map((await db.all("SELECT id, name FROM members WHERE role = 'coach'")).map((m) => [m.id, m.name]));
  const published = (await publishedSchedule(db, year, month)).filter((s) => s.coach_id != null).map((s) => ({ ...scheduleOut(s), coach_name: names.get(s.coach_id) ?? '?', mine: s.coach_id === coach.id }));
  return c.json({ coach_id: coach.id, coach_name: coach.name, ...avail, published });
});
liff.get('/schedule/pattern', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  return c.json(await getPattern(c.get('db'), coach.id));
});
liff.put('/schedule/pattern', async (c) => {
  const coach = await requireMemberRole(c, 'coach');
  const body = await readJson(c);
  if (!Array.isArray(body?.entries)) fail(422, [{ type: 'list_type', loc: ['body', 'entries'], msg: 'Input should be a valid list' }]);
  const entries = body.entries.map((e) => parseBody(e, { weekday: 'int', shift: 'str' }));
  return c.json({ status: 'success', count: await setPattern(c.get('db'), coach.id, entries) });
});

liff.get('/schedule', async (c) => {
  await requireMemberRole(c, 'coach');
  const year = queryParam(c, 'year', 'int'); const month = queryParam(c, 'month', 'int');
  if (year === null || month === null) fail(422, [['year', year], ['month', month]].filter(([, v]) => v === null).map(([k]) => ({ type: 'missing', loc: ['query', k], msg: 'Field required', input: null })));
  if (month < 1 || month > 12) fail(500, 'Internal Server Error');
  return c.json((await publishedSchedule(c.get('db'), year, month)).map(scheduleOut));
});

// ---------- 場租教練：獨立的約課入口（店內教練、會員都進不來）----------
liff.get('/venue-bookings/slots', async (c) => {
  const coach = await currentVenueCoach(c);
  const date = queryParam(c, 'date', 'date');
  if (date === null) fail(422, [{ type: 'missing', loc: ['query', 'date'], msg: 'Field required', input: null }]);
  return c.json(await venueSlots(c.get('db'), coach.id, { date, area: queryParam(c, 'area', 'str', 'strength') }));
});
liff.get('/venue-bookings/contracts', async (c) => {
  const coach = await currentVenueCoach(c);
  return c.json(await venueContracts(c.get('db'), coach.id));
});
liff.get('/venue-bookings/mine', async (c) => {
  const coach = await currentVenueCoach(c);
  return c.json(await venueBookingsOf(c.get('db'), coach.id));
});
// 一樓重訓區：客人留姓名就好
liff.post('/venue-bookings', async (c) => {
  const coach = await currentVenueCoach(c);
  const p = parseBody(await readJson(c), { customer_name: 'str', customer_phone: 'str?', party_size: ['int', 1], slot_date: 'date', slot_start_time: 'time', area: ['str', 'strength'] });
  return c.json(venueBookingOut(await bookGym(c.get('db'), coach.id, p)));
});
// 二樓皮拉提斯：用自己學生的票券約
liff.post('/venue-bookings/pilates', async (c) => {
  const coach = await currentVenueCoach(c);
  const p = parseBody(await readJson(c), { contract_id: 'int', slot_date: 'date', slot_start_time: 'time', allow_over: ['bool', false] });
  return c.json(bookingOut(await bookPilates(c.get('db'), coach.id, p)));
});
liff.post('/venue-bookings/:area/:id/cancel', async (c) => {
  const coach = await currentVenueCoach(c);
  await cancelOwn(c.get('db'), coach.id, { area: c.req.param('area'), id: Number(c.req.param('id')) });
  return c.json({ status: 'success' });
});

// ---------- LINE webhook：目前只驗簽（事件處理尚未實作，與原本相同）----------
export const lineWebhook = new Hono();
lineWebhook.post('/webhook', async (c) => {
  const body = new Uint8Array(await c.req.arrayBuffer());
  const ok = await verifySignature(c.env.LINE_CHANNEL_SECRET, body, c.req.header('X-Line-Signature') ?? '');
  if (!ok) return c.json({ detail: '簽章驗證失敗' }, 401);
  // 圖文選單的「聯絡我們」會讓客人送出關鍵字，這裡回一張 Flex 卡片（電話、地圖、Instagram、官網）
  let events = [];
  try { events = JSON.parse(new TextDecoder().decode(body)).events ?? []; } catch { /* 內容不是 JSON 就當作沒有事件 */ }
  for (const event of events) {
    if (event.type === 'message' && event.message?.type === 'text' && event.message.text.trim() === CONTACT_KEYWORD && event.replyToken) {
      await replyMessages(c.env, event.replyToken, [contactFlex()]);
    }
  }
  return c.json({ status: 'ok' });
});

// ---------- 內部排程端點（原本給 Railway Cron 用；Cloudflare 上改用 Cron Triggers，這裡保留相容）----------
export const internal = new Hono();
internal.post('/cron/daily', async (c) => {
  const secret = c.req.header('x-internal-secret');
  if (secret === undefined) return c.json({ detail: [{ type: 'missing', loc: ['header', 'x-internal-secret'], msg: 'Field required' }] }, 422);
  if (!c.env.INTERNAL_CRON_SECRET || secret !== c.env.INTERNAL_CRON_SECRET) return c.json({ detail: '密鑰錯誤' }, 401);
  return c.json({ status: 'ok' });
});

