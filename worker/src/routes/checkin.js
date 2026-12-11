// 進館紀錄（後台）：櫃台用手機相機或條碼槍掃會員卡 QR，掃到就直接寫入資料庫。
// 權限：店長、櫃台、教練帳號都能掃（教練有時也會顧櫃台）；刪除錯誤紀錄只有店長。
import { Hono } from 'hono';
import { requireRole } from '../lib/auth.js';
import { fail, parseBody, pathId, queryParam, readJson } from '../lib/http.js';
import { taipeiToday } from '../lib/time.js';
import { render } from '../render.js';
import { refundSession } from '../services/signin.js';
import { lapsedMembers, memberIdFromCardToken, recordCheckin, todayCheckins, trackingSince, visitHistory, visitSummary } from '../services/checkins.js';

export const checkinRoutes = new Hono();
const ROLES = ['manager', 'front_desk', 'coach'];

checkinRoutes.get('/page', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const db = c.get('db');
  const today = taipeiToday();
  const days = Math.min(Math.max(queryParam(c, 'days', 'int', 14), 1), 365);
  const [rows, lapsed, since] = await Promise.all([todayCheckins(db, today), lapsedMembers(db, days, today), trackingSince(db)]);
  return render(c, 'admin/checkin.html', { current_user: user, active: 'checkin', today, today_rows: rows, lapsed, days, since, can_delete: ['manager', 'super_admin'].includes(user.role) });
});

// 掃碼（相機或條碼槍送來的 QR 內容）
checkinRoutes.post('/scan', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const p = parseBody(await readJson(c), { token: 'str' });
  const memberId = await memberIdFromCardToken(c.env, p.token);
  return c.json(await recordCheckin(c.get('db'), { memberId, method: 'scan', adminId: user.id }));
});

// 手動點名（會員手機沒電、網路不通時的備案）
checkinRoutes.post('/manual', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const p = parseBody(await readJson(c), { member_id: 'int' });
  return c.json(await recordCheckin(c.get('db'), { memberId: p.member_id, method: 'manual', adminId: user.id }));
});

// 手動點名用的搜尋：姓名、會員編號、卡號、電話（打 3 碼以上數字，0912-345-678 這種寫法也找得到）
const PHONE_SQL = "replace(replace(replace(replace(coalesce(phone, ''), '-', ''), ' ', ''), '(', ''), ')', '')";
checkinRoutes.get('/search', async (c) => {
  await requireRole(c, ...ROLES);
  const q = (c.req.query('q') ?? '').trim();
  if (!q) return c.json([]);
  const like = `%${q}%`;
  const digits = q.replace(/\D/g, '');
  const byPhone = digits.length >= 3;
  const rows = await c.get('db').all(
    `SELECT id, name, member_no, membership_card_no, membership_active_until FROM members
     WHERE is_active = 1 AND (role IS NULL OR role = 'student') AND (name LIKE ? OR member_no LIKE ? OR membership_card_no LIKE ?${byPhone ? ` OR ${PHONE_SQL} LIKE ?` : ''}) ORDER BY name LIMIT 12`,
    like, like, like, ...(byPhone ? [`%${digits}%`] : []));
  return c.json(rows);
});

// 某位會員的到訪歷史
checkinRoutes.get('/member/:id', async (c) => {
  await requireRole(c, ...ROLES);
  const db = c.get('db');
  const id = pathId(c, 'id');
  const m = await db.first('SELECT id, name, member_no, membership_active_until FROM members WHERE id = ?', id);
  if (!m) fail(404, '找不到會員');
  const [summary, history] = await Promise.all([visitSummary(db, id), visitHistory(db, id)]);
  return c.json({ member: m, summary, history });
});

checkinRoutes.post('/:id/delete', async (c) => {
  await requireRole(c, 'manager');
  const id = pathId(c, 'id');
  await refundSession(c.get('db'), { checkinId: id }); // 場租學生這次入場扣的票退回去
  const meta = await c.get('db').run('DELETE FROM checkins WHERE id = ?', id);
  if (!meta.changes) fail(404, '找不到這筆紀錄');
  return c.json({ status: 'deleted' });
});
