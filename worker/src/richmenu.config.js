// Ultra 的圖文選單設定：身分、可選的功能、預設內容、怎麼找出某個身分的人。
// 選單管理模組（src/modules/richmenu）本身不認得 Ultra，所有專案專屬的東西都集中在這裡。
import { CONTACT_KEYWORD } from './lib/contact.js';
import { MEMBER_KIND_SQL } from './services/people.js';

// 與 liff/shared.js 的 LIFF_ID 同一個（所有頁面共用一個 LIFF，用 /頁面/ 開啟）
const LIFF = 'https://liff.line.me/2007905512-Vv8dar8X';
const uri = (path) => `${LIFF}/${path}/`;

const contact = { kind: 'message', text: CONTACT_KEYWORD };
const website = { kind: 'uri', uri: 'https://ultrafitness.com.tw' };
const p = (preset) => ({ kind: 'preset', preset });

export const richMenuConfig = {
  // isDefault：還沒綁定身分的人看到的選單（設成 LINE 的預設選單）；其他身分是個別綁給使用者的
  identities: [
    { key: 'default', label: '通用版', hint: '還沒綁定身分的人看到的選單', isDefault: true },
    { key: 'student', label: '學員版', hint: '有教練課合約的學員' },
    { key: 'membership', label: '會籍學員版', hint: '只有會籍、沒有教練課的會員' },
    { key: 'coach', label: '教練版', hint: '店內教練' },
    { key: 'venue_coach', label: '場租教練版', hint: '場租教練（跟一般會員分開的入口）' },
    { key: 'venue_student', label: '場租學員版', hint: '場租教練的學生（持電子票券，入場由櫃檯掃會員卡）' },
  ],

  // 每一格可以選的「功能」。要新增功能（例如新的 LIFF 頁面）就加在這裡。
  presets: [
    { key: 'liff_bind', label: '會員綁定', uri: uri('bind') },
    { key: 'liff_card', label: '會員卡', uri: uri('card') },
    { key: 'liff_booking', label: '預約課程（教練幫學員約課）', uri: uri('booking') },
    { key: 'liff_my_bookings', label: '我的預約（教練）', uri: uri('my-bookings') },
    { key: 'liff_venue_booking', label: '預約課程（場租教練）', uri: uri('venue-booking') },
    { key: 'liff_venue_my_bookings', label: '我的預約（場租教練）', uri: uri('venue-my-bookings') },
    { key: 'liff_my_courses', label: '我的課程（接下來的課＋合約與上課日期）', uri: uri('my-courses') },
    { key: 'liff_inbody', label: 'InBody 體測紀錄', uri: uri('inbody') },
    { key: 'liff_inbody_upload', label: 'InBody 上傳（教練）', uri: uri('inbody-upload') },
    { key: 'liff_tickets', label: '我的票券（場租學員）', uri: uri('tickets') },
    { key: 'liff_checkin', label: '今天的學生（教練簽到）', uri: uri('checkin') },
    { key: 'liff_schedule', label: '排班（教練）', uri: uri('schedule') },
    { key: 'liff_students', label: '我的學員綁定（教練）', uri: uri('students') },
    // 員工在 LINE 裡一鍵進後台（後台帳號要先綁定 LINE；沒綁定的會被帶到登入頁輸入一次帳密）
    { key: 'liff_admin_login', label: '員工後台（用 LINE 登入）', uri: uri('admin-login') },
  ],

  // 第一次開啟編輯頁時的預設內容（由左到右、由上到下）。對應 richmenu-images/ 裡的五張圖。
  // 已綁定的客人不需要看地圖，電話／地圖／Instagram／官網都收進「聯絡我們」（送出關鍵字，webhook 回 Flex 卡片）。
  defaults: {
    default: { layout: 'compact_1', areas: [p('liff_bind')] },
    student: { layout: 'large_1_2', areas: [p('liff_card'), p('liff_my_courses'), p('liff_inbody')] },
    membership: { layout: 'large_2h', areas: [p('liff_card'), p('liff_inbody')] },
    coach: { layout: 'large_1_3', areas: [p('liff_checkin'), p('liff_my_bookings'), p('liff_schedule'), p('liff_booking')] },
    // 教練版建議：把「InBody 上傳（教練）」「我的學員綁定（教練）」也排進去（可在後台選單編輯頁自己調整）
    venue_coach: { layout: 'compact_2', areas: [p('liff_venue_booking'), p('liff_venue_my_bookings')] },
    venue_student: { layout: 'compact_2', areas: [p('liff_card'), p('liff_tickets')] },
  },

  // 某個身分目前有哪些人（發布時要把這些人換成新選單）
  async usersFor(db, identity) {
    if (identity === 'venue_coach') return db.all('SELECT line_user_id FROM venue_rental_coaches WHERE line_user_id IS NOT NULL AND is_active = 1');
    return db.all(`SELECT m.line_user_id FROM members m WHERE m.line_user_id IS NOT NULL AND m.is_active = 1 AND (${MEMBER_KIND_SQL}) = ?`, identity);
  },

  // 後台「指定個人身分」：搜尋已綁定 LINE 的人（姓名、會員編號），並回報他目前「自動判斷」的身分
  async people(db, q) {
    const like = `%${q}%`;
    const members = await db.all(`SELECT m.name, m.member_no, m.line_user_id, (${MEMBER_KIND_SQL}) AS kind FROM members m WHERE m.line_user_id IS NOT NULL AND m.is_active = 1 AND (m.name LIKE ? OR m.member_no LIKE ?) ORDER BY m.name LIMIT 30`, like, like);
    const venue = await db.all('SELECT name, line_user_id FROM venue_rental_coaches WHERE line_user_id IS NOT NULL AND is_active = 1 AND name LIKE ? ORDER BY name LIMIT 30', like);
    return [
      ...members.map((m) => ({ lineUserId: m.line_user_id, name: m.name, note: m.member_no, ruleIdentity: m.kind })),
      ...venue.map((v) => ({ lineUserId: v.line_user_id, name: v.name, note: '場租教練', ruleIdentity: 'venue_coach' })),
    ];
  },

  // 這個 LINE 帳號「自動判斷」的身分；找不到這個人回 undefined
  async ruleIdentityOf(db, lineUserId) {
    const m = await db.first(`SELECT (${MEMBER_KIND_SQL}) AS kind FROM members m WHERE m.line_user_id = ? AND m.is_active = 1`, lineUserId);
    if (m) return m.kind;
    const v = await db.first('SELECT id FROM venue_rental_coaches WHERE line_user_id = ? AND is_active = 1', lineUserId);
    return v ? 'venue_coach' : undefined;
  },
};
