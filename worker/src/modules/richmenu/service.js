// 圖文選單管理的核心：草稿 → 發布到 LINE → 舊版保留供還原。
// 這個資料夾不引用專案其他程式，各專案只要提供 config（身分清單、功能清單、預設內容、怎麼找出某身分的使用者）。
import { HttpError } from '../../lib/http.js';
import { ActionError, normalizeArea, toLineAction } from './actions.js';
import { MAX_IMAGE_BYTES, SIZES, LAYOUTS, imageInfo, layoutAreas } from './layouts.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
const API = 'https://api.line.me/v2/bot';
const API_DATA = 'https://api-data.line.me/v2/bot';
const bad = (msg, status = 400) => new HttpError(status, msg);
const clean = (s) => (typeof s === 'string' ? s.trim() : '');

// ---------- LINE ----------
async function line(env, method, path, { json, bytes, type, data } = {}) {
  const headers = { authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (bytes) { headers['content-type'] = type; body = bytes; }
  else if (method === 'POST') body = ''; // 沒有內容的 POST 也要有 Content-Length，否則 LINE 回 411
  const res = await fetch(`${data ? API_DATA : API}${path}`, { method, headers, body });
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch { /* 沒有內容 */ }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, text, json: parsed };
}
const lineError = (what, r) => bad(`LINE ${what}失敗（${r.status}）：${r.text.slice(0, 300)}`, 502);

const decodeBase64 = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));

// ---------- 讀取 ----------
const identityOf = (config, key) => {
  const found = config.identities.find((i) => i.key === key);
  if (!found) throw bad('沒有這個身分', 404);
  return found;
};

const rowOut = (row) => row && ({
  id: row.id, identity: row.identity, status: row.status, name: row.name, chatBarText: row.chat_bar_text, layout: row.layout,
  areas: JSON.parse(row.areas || '[]'), hasImage: Boolean(row.image_data), imageUrl: row.image_data ? `/admin/richmenu/image/${row.id}?v=${encodeURIComponent(row.updated_at)}` : null,
  publishedAt: row.published_at, publishedBy: row.published_by, updatedAt: row.updated_at,
});

// 列表只需要知道「有沒有圖片」，所以只取 image_data 的第一個字元，不把整張圖讀出來
async function rowsFor(db, identity) {
  return db.all(`SELECT id, identity, status, name, chat_bar_text, layout, areas, substr(image_data, 1, 1) AS image_data, line_menu_id, published_at, published_by, updated_at FROM richmenu_menus WHERE identity = ? ORDER BY id DESC`, identity);
}

/** 總覽：每個身分的目前狀態 */
export async function overview(db, config) {
  const all = await db.all(`SELECT id, identity, status, name, layout, substr(image_data, 1, 1) AS image_data, published_at, updated_at FROM richmenu_menus ORDER BY id DESC`);
  return config.identities.map((ident) => {
    const mine = all.filter((r) => r.identity === ident.key);
    const live = mine.find((r) => r.status === 'live');
    const draft = mine.find((r) => r.status === 'draft');
    return {
      key: ident.key, label: ident.label, hint: ident.hint ?? '', isDefault: Boolean(ident.isDefault),
      live: rowOut(live), draft: rowOut(draft), archived: mine.filter((r) => r.status === 'archived').length,
    };
  });
}

/** 編輯畫面要的內容：有草稿用草稿，沒有就拿已發布的，再沒有就用專案的預設內容 */
export async function getEditable(db, config, identity) {
  const ident = identityOf(config, identity);
  const rows = await rowsFor(db, identity);
  const draft = rows.find((r) => r.status === 'draft');
  const live = rows.find((r) => r.status === 'live');
  const base = draft ?? live;
  if (base) {
    return { ...rowOut(base), identityLabel: ident.label, source: draft ? 'draft' : 'live', hasLive: Boolean(live), archived: rows.filter((r) => r.status === 'archived').length };
  }
  const d = config.defaults?.[identity] ?? { layout: 'large_6', areas: [] };
  const cells = layoutAreas(d.layout).length;
  return {
    id: null, identity, identityLabel: ident.label, status: 'new', source: 'default', name: `${ident.label}選單`, chatBarText: d.chatBarText ?? '選單',
    layout: d.layout, areas: Array.from({ length: cells }, (_, i) => normalizeArea(d.areas?.[i] ?? { kind: 'uri', uri: '' })),
    hasImage: false, imageUrl: null, hasLive: false, archived: 0,
  };
}

export async function imageOf(db, id) {
  const row = await db.first('SELECT image_data, image_type FROM richmenu_menus WHERE id = ?', id);
  if (!row?.image_data) throw bad('沒有圖片', 404);
  return { bytes: decodeBase64(row.image_data), type: row.image_type ?? 'image/jpeg' };
}

/** 給綁定流程用：這個身分目前發布中的 LINE 選單 ID（沒有就回 null，呼叫端再退回環境變數） */
export async function liveMenuId(db, identity) {
  return (await db.first("SELECT line_menu_id FROM richmenu_menus WHERE identity = ? AND status = 'live'", identity))?.line_menu_id ?? null;
}

// ---------- 儲存草稿 ----------
export async function saveDraft(db, config, identity, body) {
  const ident = identityOf(config, identity);
  const cells = layoutAreas(body?.layout);
  if (!cells) throw bad('版型不存在');
  const areas = Array.from({ length: cells.length }, (_, i) => normalizeArea(body.areas?.[i]));
  const name = clean(body.name).slice(0, 60) || `${ident.label}選單`;
  const chatBarText = clean(body.chatBarText).slice(0, 14) || '選單';

  const draft = await db.first("SELECT * FROM richmenu_menus WHERE identity = ? AND status = 'draft'", identity);
  const live = await db.first("SELECT image_data, image_type FROM richmenu_menus WHERE identity = ? AND status = 'live'", identity);
  let imageData = draft ? draft.image_data : live?.image_data ?? null;
  let imageType = draft ? draft.image_type : live?.image_type ?? null;
  if (typeof body.imageData === 'string' && body.imageData) {
    const bytes = decodeBase64(body.imageData);
    const info = checkImage(bytes, body.layout);
    imageData = body.imageData; imageType = info.type;
  }
  const fields = [name, chatBarText, body.layout, JSON.stringify(areas), imageData, imageType];
  if (draft) {
    await db.run(`UPDATE richmenu_menus SET name = ?, chat_bar_text = ?, layout = ?, areas = ?, image_data = ?, image_type = ?, updated_at = ${NOW_SQL} WHERE id = ?`, ...fields, draft.id);
  } else {
    await db.run('INSERT INTO richmenu_menus (name, chat_bar_text, layout, areas, image_data, image_type, identity, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ...fields, identity, 'draft');
  }
  return getEditable(db, config, identity);
}

function checkImage(bytes, layoutKey) {
  if (bytes.length > MAX_IMAGE_BYTES) throw bad(`圖片不能超過 1MB（目前 ${(bytes.length / 1024 / 1024).toFixed(2)}MB），請壓縮後再上傳`);
  const info = imageInfo(bytes);
  if (!info) throw bad('圖片格式只能是 JPG 或 PNG');
  const size = SIZES[LAYOUTS[layoutKey].size];
  if (info.width !== size.width || info.height !== size.height) {
    throw bad(`圖片尺寸要剛好是 ${size.width}×${size.height}（這個版型的規定），目前是 ${info.width}×${info.height}`);
  }
  return info;
}

export async function discardDraft(db, identity) {
  await db.run("DELETE FROM richmenu_menus WHERE identity = ? AND status = 'draft'", identity);
}

// ---------- 發布 ----------
export async function publish(db, env, config, identity, who, { consumeArchivedId } = {}) {
  const ident = identityOf(config, identity);
  const draft = await db.first("SELECT * FROM richmenu_menus WHERE identity = ? AND status = 'draft'", identity);
  if (!draft) throw bad('沒有草稿可以發布，請先儲存草稿');
  if (!draft.image_data) throw bad('還沒有上傳圖片');
  const bytes = decodeBase64(draft.image_data);
  checkImage(bytes, draft.layout);
  const cells = layoutAreas(draft.layout);
  const areas = JSON.parse(draft.areas);
  let lineAreas;
  try { lineAreas = cells.map((cell, i) => ({ bounds: cell.bounds, action: toLineAction(areas[i] ?? {}, config, i) })); }
  catch (error) { if (error instanceof ActionError) throw bad(error.message); throw error; }
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) throw bad('LINE_CHANNEL_ACCESS_TOKEN 尚未設定，無法發布');

  const live = await db.first("SELECT id, line_menu_id FROM richmenu_menus WHERE identity = ? AND status = 'live'", identity);
  const size = SIZES[LAYOUTS[draft.layout].size];

  // 1) 在 LINE 建立新選單並上傳圖片（失敗就整個放棄，舊選單完全不受影響）
  const created = await line(env, 'POST', '/richmenu', { json: { size: { width: size.width, height: size.height }, selected: true, name: draft.name.slice(0, 300), chatBarText: draft.chat_bar_text, areas: lineAreas } });
  if (!created.ok) throw lineError('建立選單', created);
  const menuId = created.json.richMenuId;
  const discardNew = () => line(env, 'DELETE', `/richmenu/${encodeURIComponent(menuId)}`).catch(() => {});
  try {
    const upload = await line(env, 'POST', `/richmenu/${encodeURIComponent(menuId)}/content`, { bytes, type: draft.image_type ?? 'image/jpeg', data: true });
    if (!upload.ok) throw lineError('上傳圖片', upload);

    // 2) 套用：預設選單用「設為預設」，其他身分把該身分的人批次換成新選單
    if (ident.isDefault) {
      const r = await line(env, 'POST', `/user/all/richmenu/${encodeURIComponent(menuId)}`);
      if (!r.ok) throw lineError('設為預設選單', r);
    } else {
      const users = (await config.usersFor(db, identity)).map((u) => u.line_user_id).filter(Boolean);
      for (let i = 0; i < users.length; i += 500) {
        const r = await line(env, 'POST', '/richmenu/bulk/link', { json: { richMenuId: menuId, userIds: users.slice(i, i + 500) } });
        if (!r.ok) {
          // 失敗：已經換過去的人換回舊選單，客人不會看到空白
          if (live?.line_menu_id && i > 0) await line(env, 'POST', '/richmenu/bulk/link', { json: { richMenuId: live.line_menu_id, userIds: users.slice(0, i) } }).catch(() => {});
          throw lineError('套用到使用者', r);
        }
      }
    }
  } catch (error) { await discardNew(); throw error; }

  // 3) 資料庫：舊的已發布 → 舊版，草稿 → 已發布；再刪掉 LINE 上的舊選單、只留最近兩份舊版
  const stmts = [];
  if (live) stmts.push(db.prep(`UPDATE richmenu_menus SET status = 'archived', line_menu_id = NULL, updated_at = ${NOW_SQL} WHERE id = ?`, [live.id]));
  stmts.push(db.prep(`UPDATE richmenu_menus SET status = 'live', line_menu_id = ?, published_by = ?, published_at = ${NOW_SQL}, updated_at = ${NOW_SQL} WHERE id = ?`, [menuId, who, draft.id]));
  if (consumeArchivedId) stmts.push(db.prep("DELETE FROM richmenu_menus WHERE id = ? AND status = 'archived'", [consumeArchivedId]));
  stmts.push(db.prep("DELETE FROM richmenu_menus WHERE identity = ? AND status = 'archived' AND id NOT IN (SELECT id FROM richmenu_menus WHERE identity = ? AND status = 'archived' ORDER BY id DESC LIMIT 2)", [identity, identity]));
  await db.batch(stmts);
  if (live?.line_menu_id) await line(env, 'DELETE', `/richmenu/${encodeURIComponent(live.line_menu_id)}`).catch(() => {});
  return getEditable(db, config, identity);
}

/** 還原上一版：把最近的舊版當成草稿，再發布一次 */
export async function restorePrevious(db, env, config, identity, who) {
  identityOf(config, identity);
  const prev = await db.first("SELECT * FROM richmenu_menus WHERE identity = ? AND status = 'archived' ORDER BY id DESC LIMIT 1", identity);
  if (!prev) throw bad('沒有可以還原的舊版');
  await db.batch([
    db.prep("DELETE FROM richmenu_menus WHERE identity = ? AND status = 'draft'", [identity]),
    db.prep('INSERT INTO richmenu_menus (identity, status, name, chat_bar_text, layout, areas, image_data, image_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [identity, 'draft', prev.name, prev.chat_bar_text, prev.layout, prev.areas, prev.image_data, prev.image_type]),
  ]);
  return publish(db, env, config, identity, who, { consumeArchivedId: prev.id });
}
