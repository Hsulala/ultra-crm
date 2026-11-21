// InBody 體測：後台上傳（店長、櫃台、教練；教練只能處理自己帶的學員）＋ 限時簽章的檔案下載連結（給學員的 PDF／照片）。
import { Hono } from 'hono';
import { requireRole } from '../lib/auth.js';
import { fail, parseBody, pathId, readJson } from '../lib/http.js';
import { jpegToPdf } from '../lib/pdf.js';
import { signToken, verifyToken } from '../lib/token.js';
import { taipeiToday } from '../lib/time.js';
import { render } from '../render.js';
import { FIELDS, aiEnabled, coachSettings, saveCoachSettings, canAccessMember, checkImage, cleanValues, createRecord, deleteRecord, extractFromImage, imageOf, recentRecords, searchStudents } from '../services/inbody.js';

const ROLES = ['manager', 'front_desk', 'coach'];
export const FILE_TTL_SECONDS = 600;

export const inbodyAdmin = new Hono();

inbodyAdmin.get('/page', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const records = await recentRecords(c.get('db'), user);
  return render(c, 'admin/inbody.html', { current_user: user, active: 'inbody', today: taipeiToday(), ai_enabled: aiEnabled(c.env), fields: FIELDS, field_keys: FIELDS.map((f) => f.key), records, is_coach: user.role === 'coach', can_configure: user.role === 'super_admin' || user.role === 'manager', coach_settings: await coachSettings(c.get('db'), c.env) });
});

// 教練在 LINE 上傳的範圍設定（只有店長）
inbodyAdmin.post('/settings', async (c) => {
  await requireRole(c, 'manager');
  const p = parseBody(await readJson(c), { scope: 'str', history: 'str' });
  await saveCoachSettings(c.get('db'), p);
  return c.json({ status: 'success' });
});

inbodyAdmin.get('/students', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const q = (c.req.query('q') ?? '').trim();
  return c.json(q ? await searchStudents(c.get('db'), user, q) : []);
});

// 照片 → 自動讀數字（只回傳建議值，還沒存；教練要核對後才送出儲存）
inbodyAdmin.post('/extract', async (c) => {
  await requireRole(c, ...ROLES);
  const p = parseBody(await readJson(c), { image_base64: 'str' });
  const image = checkImage(p.image_base64, { required: true });
  return c.json(await extractFromImage(c.env, image.base64));
});

inbodyAdmin.post('/records', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const db = c.get('db');
  const schema = { member_id: 'int', measured_on: 'date', note: 'str?', image_base64: 'str?' };
  for (const f of FIELDS) schema[f.key] = 'float?';
  const p = parseBody(await readJson(c), schema);
  if (!await canAccessMember(db, user, p.member_id)) fail(403, '找不到這位學員，或不是你帶的學員');
  const image = checkImage(p.image_base64);
  const id = await createRecord(db, { memberId: p.member_id, measuredOn: p.measured_on, values: cleanValues(p, { strict: true }), note: p.note, image, adminId: user.id });
  return c.json({ status: 'success', id });
});

// 後台看照片（登入的 Cookie 驗證；教練只能看自己學員的）
inbodyAdmin.get('/image/:id', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const db = c.get('db');
  const rec = await db.first('SELECT member_id FROM inbody_records WHERE id = ?', pathId(c, 'id'));
  if (!rec || !await canAccessMember(db, user, rec.member_id)) fail(404, '找不到照片');
  const { bytes, type } = await imageOf(db, pathId(c, 'id'));
  return new Response(bytes, { headers: { 'content-type': type, 'cache-control': 'private, max-age=300' } });
});

inbodyAdmin.post('/records/:id/delete', async (c) => {
  const user = await requireRole(c, ...ROLES);
  const db = c.get('db');
  const rec = await db.first('SELECT member_id FROM inbody_records WHERE id = ?', pathId(c, 'id'));
  if (!rec || !await canAccessMember(db, user, rec.member_id)) fail(404, '找不到這筆紀錄');
  await deleteRecord(db, pathId(c, 'id'));
  return c.json({ status: 'deleted' });
});

// ---------- 給學員的檔案連結（LINE 內建瀏覽器沒辦法帶登入標頭，所以用限時簽章網址）----------
export const inbodyFiles = new Hono();

export const fileLinks = async (env, recordId) => {
  const t = await signToken(env.SESSION_SECRET_KEY, 'inbody-file', recordId, FILE_TTL_SECONDS);
  return { pdf_url: `/files/inbody/${recordId}/report.pdf?t=${encodeURIComponent(t)}`, photo_url: `/files/inbody/${recordId}/photo.jpg?t=${encodeURIComponent(t)}` };
};

async function checked(c) {
  const id = pathId(c, 'id');
  const data = await verifyToken(c.env.SESSION_SECRET_KEY, 'inbody-file', c.req.query('t'));
  if (data === null || Number(data) !== id) fail(403, '連結已失效，請回到 LINE 重新開啟');
  return { id, ...await imageOf(c.get('db'), id) };
}
const NO_STORE = { 'cache-control': 'private, no-store' };

inbodyFiles.get('/inbody/:id/report.pdf', async (c) => {
  const { id, bytes } = await checked(c);
  const rec = await c.get('db').first('SELECT measured_on FROM inbody_records WHERE id = ?', id);
  return new Response(jpegToPdf(bytes, `InBody ${rec?.measured_on ?? ''}`), { headers: { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="inbody-${rec?.measured_on ?? id}.pdf"`, ...NO_STORE } });
});
inbodyFiles.get('/inbody/:id/photo.jpg', async (c) => {
  const { bytes, type } = await checked(c);
  return new Response(bytes, { headers: { 'content-type': type, ...NO_STORE } });
});
