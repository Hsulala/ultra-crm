// InBody 體測紀錄：數字、照片、AI 讀取、權限範圍。
import { HttpError } from '../lib/http.js';
import { isDate } from '../lib/time.js';
import { jpegInfo } from '../lib/pdf.js';

export const MAX_IMAGE_BYTES = 1_000_000;

// 欄位、單位、合理範圍（超出範圍多半是 AI 讀錯或手誤）
export const FIELDS = [
  { key: 'weight', label: '體重', unit: 'kg', min: 10, max: 300, int: false },
  { key: 'skeletal_muscle', label: '骨骼肌重', unit: 'kg', min: 3, max: 100, int: false },
  { key: 'body_fat_mass', label: '體脂肪重', unit: 'kg', min: 0.5, max: 200, int: false },
  { key: 'body_fat_pct', label: '體脂肪率', unit: '%', min: 1, max: 70, int: false },
  { key: 'bmi', label: 'BMI', unit: '', min: 8, max: 70, int: false },
  { key: 'bmr', label: '基礎代謝率', unit: 'kcal', min: 500, max: 5000, int: true },
  { key: 'visceral_fat', label: '內臟脂肪等級', unit: '', min: 1, max: 30, int: true },
  { key: 'inbody_score', label: 'InBody 分數', unit: '分', min: 0, max: 100, int: true },
  { key: 'body_water', label: '身體水分', unit: 'L', min: 5, max: 150, int: false },
];

/** 整理數字欄位。strict：超出範圍丟錯（手動輸入）；否則改成 null（AI 讀出來的值） */
export function cleanValues(input, { strict }) {
  const out = {};
  for (const f of FIELDS) {
    const raw = input?.[f.key];
    if (raw === undefined || raw === null || raw === '') { out[f.key] = null; continue; }
    const n = typeof raw === 'number' ? raw : Number(String(raw).replace(/[^\d.\-]/g, ''));
    const ok = Number.isFinite(n) && n >= f.min && n <= f.max;
    if (!ok) {
      if (strict) throw new HttpError(400, `${f.label}的數字不合理（${raw}），請再確認`);
      out[f.key] = null; continue;
    }
    out[f.key] = f.int ? Math.round(n) : Math.round(n * 10) / 10;
  }
  return out;
}

const bytesOf = (base64) => {
  try { return Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0)); } catch { throw new HttpError(400, '照片資料不正確'); }
};

/** 驗證照片（一律要求 JPEG；網頁端會先轉好）；回傳 { base64, bytes, info } */
export function checkImage(base64, { required = false } = {}) {
  if (!base64) { if (required) throw new HttpError(400, '請先選擇照片'); return null; }
  const bytes = bytesOf(base64);
  if (bytes.length > MAX_IMAGE_BYTES) throw new HttpError(400, '照片太大（上限約 1MB），請重新拍攝或縮小');
  const info = jpegInfo(bytes);
  if (!info) throw new HttpError(400, '照片必須是 JPEG 格式');
  return { base64, bytes, info };
}

// ---------- 權限範圍 ----------
// 店長／櫃台看全部；教練只看自己帶的學員（有合約、教練是自己）
export function scopeOf(user) {
  if (user.role !== 'coach') return { all: true };
  if (!user.linked_member_id) throw new HttpError(400, '這個教練帳號尚未連結對應的會員資料，請聯絡店長設定');
  return { all: false, coachId: user.linked_member_id };
}
const COACH_CLAUSE = 'EXISTS (SELECT 1 FROM contract_members cm JOIN contracts c ON c.id = cm.contract_id WHERE cm.member_id = m.id AND c.coach_id = ?)';

export async function canAccessMember(db, user, memberId) {
  const scope = scopeOf(user);
  if (scope.all) return !!await db.first('SELECT id FROM members WHERE id = ?', memberId);
  return !!await db.first(`SELECT m.id FROM members m WHERE m.id = ? AND ${COACH_CLAUSE}`, memberId, scope.coachId);
}

export async function searchStudents(db, user, q) {
  const scope = scopeOf(user);
  const like = `%${q}%`;
  const clause = scope.all ? '' : `AND ${COACH_CLAUSE}`;
  const args = scope.all ? [like, like] : [like, like, scope.coachId];
  return db.all(`SELECT m.id, m.name, m.member_no FROM members m WHERE m.is_active = 1 AND (m.role IS NULL OR m.role = 'student') AND (m.name LIKE ? OR m.member_no LIKE ?) ${clause} ORDER BY m.name LIMIT 12`, ...args);
}

const COLS = 'r.id, r.member_id, r.measured_on, r.weight, r.skeletal_muscle, r.body_fat_mass, r.body_fat_pct, r.bmi, r.bmr, r.visceral_fat, r.inbody_score, r.body_water, r.note, r.has_image, r.created_at';

/** 後台「最近上傳」：店長看全部，教練只看自己學員的 */
export async function recentRecords(db, user, limit = 40) {
  const scope = scopeOf(user);
  const clause = scope.all ? '' : `WHERE ${COACH_CLAUSE}`;
  return db.all(`SELECT ${COLS}, m.name, m.member_no FROM inbody_records r JOIN members m ON m.id = r.member_id ${clause} ORDER BY r.measured_on DESC, r.id DESC LIMIT ${Number(limit)}`, ...(scope.all ? [] : [scope.coachId]));
}

/** 學員自己的紀錄（新的在前） */
export const recordsOfMember = (db, memberId) => db.all(`SELECT ${COLS} FROM inbody_records r WHERE r.member_id = ? ORDER BY r.measured_on DESC, r.id DESC`, memberId);

export async function createRecord(db, { memberId, measuredOn, values, note, image, adminId, byMemberId }) {
  if (!isDate(measuredOn)) throw new HttpError(400, '測量日期不正確');
  if (values.weight === null && values.body_fat_pct === null && values.skeletal_muscle === null && !image) throw new HttpError(400, '至少要填體重、體脂肪率或骨骼肌重其中一項，或附上照片');
  const cols = ['member_id', 'measured_on', ...FIELDS.map((f) => f.key), 'note', 'has_image', 'uploaded_by_admin_id', 'uploaded_by_member_id'];
  const args = [memberId, measuredOn, ...FIELDS.map((f) => values[f.key]), note?.trim() || null, image ? 1 : 0, adminId ?? null, byMemberId ?? null];
  const stmts = [db.prep(`INSERT INTO inbody_records (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, args)];
  if (image) {
    // 同一批寫入：緊接著用 last_insert_rowid() 取剛剛那筆的 id
    stmts.push(db.prep('INSERT INTO inbody_images (record_id, image_data, image_type, width, height) VALUES (last_insert_rowid(), ?, ?, ?, ?)',
      [image.base64, 'image/jpeg', image.info.width, image.info.height]));
  }
  const results = await db.batch(stmts);
  return Number(results[0].meta.last_row_id);
}

export async function imageOf(db, recordId) {
  const row = await db.first('SELECT image_data, image_type FROM inbody_images WHERE record_id = ?', recordId);
  if (!row) throw new HttpError(404, '這筆紀錄沒有照片');
  return { bytes: bytesOf(row.image_data), type: row.image_type };
}

export const deleteRecord = (db, id) => db.batch([db.prep('DELETE FROM inbody_images WHERE record_id = ?', [id]), db.prep('DELETE FROM inbody_records WHERE id = ?', [id])]);

// ---------- 教練在 LINE 上傳（LIFF）----------
// 兩個可調整的設定（店長在後台 InBody 頁調整；沒設定才看 wrangler vars 的預設值）：
//   INBODY_COACH_SCOPE   = any（預設）：教練可選自己的學員＋任何啟用中的會員（代純會籍會員 key-in）／ mine：只能選自己的學員
//   INBODY_COACH_HISTORY = mine（預設）：只有自己的學員才顯示上次紀錄做比較 ／ all：任何人都顯示
// 優先用後台「教練上傳設定」（app_settings 表），沒設定才看環境變數，最後用預設值
export async function coachSettings(db, env) {
  const rows = await db.all("SELECT key, value FROM app_settings WHERE key IN ('inbody_coach_scope', 'inbody_coach_history')");
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    scope: (m.inbody_coach_scope ?? env.INBODY_COACH_SCOPE) === 'mine' ? 'mine' : 'any',
    history: (m.inbody_coach_history ?? env.INBODY_COACH_HISTORY) === 'all' ? 'all' : 'mine',
  };
}
export async function saveCoachSettings(db, { scope, history }) {
  if (!['any', 'mine'].includes(scope) || !['all', 'mine'].includes(history)) throw new HttpError(400, '設定值不正確');
  await db.batch([
    db.prep("INSERT INTO app_settings (key, value) VALUES ('inbody_coach_scope', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [scope]),
    db.prep("INSERT INTO app_settings (key, value) VALUES ('inbody_coach_history', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [history]),
  ]);
}

const MEMBER_ROLE_CLAUSE = "(m.role IS NULL OR m.role = 'student')";
const MINE_SQL = 'EXISTS (SELECT 1 FROM contract_members cm JOIN contracts c ON c.id = cm.contract_id WHERE cm.member_id = m.id AND c.coach_id = ?)';

export async function coachPickList(db, settings, coachId, q) {
  const base = `SELECT m.id, m.name, m.member_no, (m.line_user_id IS NOT NULL) AS bound, ${MINE_SQL} AS mine FROM members m WHERE m.is_active = 1 AND ${MEMBER_ROLE_CLAUSE}`;
  const any = settings.scope === 'any';
  let rows;
  if (q && any) rows = await db.all(`${base} AND (m.name LIKE ? OR m.member_no LIKE ?) ORDER BY mine DESC, m.name LIMIT 20`, coachId, `%${q}%`, `%${q}%`);
  else if (q) rows = await db.all(`${base} AND ${MINE_SQL} AND (m.name LIKE ? OR m.member_no LIKE ?) ORDER BY m.name LIMIT 20`, coachId, coachId, `%${q}%`, `%${q}%`);
  else rows = await db.all(`${base} AND ${MINE_SQL} ORDER BY m.name LIMIT 200`, coachId, coachId);
  return rows.map((r) => ({ id: r.id, name: r.name, member_no: r.member_no, bound: !!r.bound, mine: !!r.mine }));
}

export const isPickableMember = (db, memberId) =>
  db.first(`SELECT m.id FROM members m WHERE m.id = ? AND m.is_active = 1 AND ${MEMBER_ROLE_CLAUSE}`, memberId);

/** 這筆之前最近的一筆（同日以較小 id 為前） */
export const previousRecord = (db, memberId, measuredOn, beforeId) =>
  db.first(`SELECT ${COLS} FROM inbody_records r WHERE r.member_id = ? AND r.id != ? AND (r.measured_on < ? OR (r.measured_on = ? AND r.id < ?)) ORDER BY r.measured_on DESC, r.id DESC LIMIT 1`, memberId, beforeId, measuredOn, measuredOn, beforeId);

export const recordById = (db, id) => db.first(`SELECT ${COLS} FROM inbody_records r WHERE r.id = ?`, id);

// ---------- AI 讀數字（選用：有設定 ANTHROPIC_API_KEY 才啟用）----------
const PROMPT = `這是一張 InBody 體組成分析報告（紙本照片或截圖）。請讀出下列欄位，只回傳一個 JSON 物件，不要有其他文字：
{"measured_on":"YYYY-MM-DD 或 null","weight":體重kg,"skeletal_muscle":骨骼肌重kg,"body_fat_mass":體脂肪重kg,"body_fat_pct":體脂肪率%,"bmi":BMI,"bmr":基礎代謝率kcal,"visceral_fat":內臟脂肪等級,"inbody_score":InBody分數,"body_water":身體水分L}
規則：數字欄位只給數字（不含單位）；看不清楚或報告上沒有的欄位一律給 null，不要猜；測量日期若是民國年請換成西元年。`;

export const aiEnabled = (env) => Boolean(env.ANTHROPIC_API_KEY);

export async function extractFromImage(env, base64, fetchImpl = fetch) {
  if (!aiEnabled(env)) return { enabled: false };
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: env.INBODY_AI_MODEL || 'claude-sonnet-5-5',
        max_tokens: 600,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
          { type: 'text', text: PROMPT },
        ] }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) { console.error('[inbody] AI 回應錯誤', res.status, (await res.text()).slice(0, 300)); return { enabled: true, error: '自動讀取暫時失敗，請手動輸入' }; }
    const data = await res.json();
    const text = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!json) return { enabled: true, error: '讀不出數字，請手動輸入' };
    const parsed = JSON.parse(json);
    return { enabled: true, measured_on: isDate(parsed.measured_on) ? parsed.measured_on : null, values: cleanValues(parsed, { strict: false }) };
  } catch (error) {
    console.error('[inbody] AI 讀取失敗', error);
    return { enabled: true, error: '自動讀取暫時失敗，請手動輸入' };
  }
}
