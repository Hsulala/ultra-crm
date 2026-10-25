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
// 身分清單存在資料庫（richmenu_identities）；專案設定裡的內建身分第一次用到時自動寫入，已存在的（含老闆改過的名稱）不覆蓋
async function identityRows(db, config) {
  await db.batch(config.identities.map((i, n) => db.prep(
    'INSERT OR IGNORE INTO richmenu_identities (key, label, hint, sort_order, is_default, is_system) VALUES (?, ?, ?, ?, ?, 1)',
    [i.key, i.label, i.hint ?? '', n, i.isDefault ? 1 : 0],
  )));
  return db.all('SELECT * FROM richmenu_identities ORDER BY sort_order, created_at, key');
}

async function identityOf(db, config, key) {
  const found = (await identityRows(db, config)).find((i) => i.key === key);
  if (!found) throw bad('沒有這個身分', 404);
  return found;
}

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
  const idents = await identityRows(db, config);
  const all = await db.all(`SELECT id, identity, status, name, layout, substr(image_data, 1, 1) AS image_data, published_at, updated_at FROM richmenu_menus ORDER BY id DESC`);
  return idents.map((ident) => {
    const mine = all.filter((r) => r.identity === ident.key);
    const live = mine.find((r) => r.status === 'live');
    const draft = mine.find((r) => r.status === 'draft');
    return {
      key: ident.key, label: ident.label, hint: ident.hint ?? '', isDefault: Boolean(ident.is_default), isSystem: Boolean(ident.is_system),
      live: rowOut(live), draft: rowOut(draft), archived: mine.filter((r) => r.status === 'archived').length,
    };
  });
}

/** 編輯畫面要的內容：有草稿用草稿，沒有就拿已發布的，再沒有就用專案的預設內容 */
export async function getEditable(db, config, identity) {
  const ident = await identityOf(db, config, identity);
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
  const ident = await identityOf(db, config, identity);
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
  const ident = await identityOf(db, config, identity);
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
    if (ident.is_default) {
      const r = await line(env, 'POST', `/user/all/richmenu/${encodeURIComponent(menuId)}`);
      if (!r.ok) throw lineError('設為預設選單', r);
    } else {
      const users = await usersForIdentity(db, config, identity);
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
  await identityOf(db, config, identity);
  const prev = await db.first("SELECT * FROM richmenu_menus WHERE identity = ? AND status = 'archived' ORDER BY id DESC LIMIT 1", identity);
  if (!prev) throw bad('沒有可以還原的舊版');
  await db.batch([
    db.prep("DELETE FROM richmenu_menus WHERE identity = ? AND status = 'draft'", [identity]),
    db.prep('INSERT INTO richmenu_menus (identity, status, name, chat_bar_text, layout, areas, image_data, image_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [identity, 'draft', prev.name, prev.chat_bar_text, prev.layout, prev.areas, prev.image_data, prev.image_type]),
  ]);
  return publish(db, env, config, identity, who, { consumeArchivedId: prev.id });
}

// ---------- 身分管理（老闆可以自己新增、改名、刪除） ----------
export async function listIdentities(db, config) {
  return (await identityRows(db, config)).map((i) => ({ key: i.key, label: i.label, hint: i.hint, isDefault: Boolean(i.is_default), isSystem: Boolean(i.is_system) }));
}

function cleanLabel(label, hint) {
  const l = clean(label); const h = clean(hint);
  if (!l) throw bad('身分名稱不能空白');
  if (l.length > 20) throw bad('身分名稱最多 20 字');
  if (h.length > 60) throw bad('說明最多 60 字');
  return [l, h];
}

export async function createIdentity(db, config, { label, hint }) {
  const rows = await identityRows(db, config);
  const [l, h] = cleanLabel(label, hint);
  if (rows.some((r) => r.label === l)) throw bad('已經有同名的身分');
  const key = `c${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const order = Math.max(0, ...rows.map((r) => r.sort_order)) + 1;
  await db.run('INSERT INTO richmenu_identities (key, label, hint, sort_order, is_default, is_system) VALUES (?, ?, ?, ?, 0, 0)', key, l, h, order);
  return listIdentities(db, config);
}

export async function updateIdentity(db, config, key, { label, hint }) {
  const rows = await identityRows(db, config);
  if (!rows.some((r) => r.key === key)) throw bad('沒有這個身分', 404);
  const [l, h] = cleanLabel(label, hint);
  if (rows.some((r) => r.label === l && r.key !== key)) throw bad('已經有同名的身分');
  await db.run(`UPDATE richmenu_identities SET label = ?, hint = ?, updated_at = ${NOW_SQL} WHERE key = ?`, l, h, key);
  return listIdentities(db, config);
}

/** 只能刪自己新增的身分；還有人被指定成這個身分時要先改掉 */
export async function deleteIdentity(db, env, config, key) {
  const row = (await identityRows(db, config)).find((r) => r.key === key);
  if (!row) throw bad('沒有這個身分', 404);
  if (row.is_system) throw bad('內建身分不能刪除（可以改名）');
  const n = await db.value('SELECT count(*) FROM richmenu_overrides WHERE identity = ?', key);
  if (n > 0) throw bad(`還有 ${n} 個人被指定成這個身分，請先把他們改成別的身分`);
  const live = await db.first("SELECT line_menu_id FROM richmenu_menus WHERE identity = ? AND status = 'live'", key);
  if (live?.line_menu_id && env.LINE_CHANNEL_ACCESS_TOKEN) await line(env, 'DELETE', `/richmenu/${encodeURIComponent(live.line_menu_id)}`).catch(() => {});
  await db.batch([db.prep('DELETE FROM richmenu_menus WHERE identity = ?', [key]), db.prep('DELETE FROM richmenu_identities WHERE key = ?', [key])]);
  return listIdentities(db, config);
}

// ---------- 每個人是哪個身分 ----------
/** 這個人實際的身分：老闆手動指定的優先，沒有就用系統自動判斷的 */
export async function resolveIdentity(db, lineUserId, ruleKey) {
  const o = lineUserId ? await db.first('SELECT identity FROM richmenu_overrides WHERE line_user_id = ?', lineUserId) : null;
  return o?.identity ?? ruleKey;
}

/** 綁定時要給這個人的選單：有手動指定的身分用它，沒有就用自動判斷的；沒發布過就回 id: null */
export async function menuIdForPerson(db, lineUserId, ruleKey) {
  const o = lineUserId ? await db.first('SELECT identity FROM richmenu_overrides WHERE line_user_id = ?', lineUserId) : null;
  const key = o?.identity ?? ruleKey;
  const row = await db.first('SELECT is_default FROM richmenu_identities WHERE key = ?', key);
  if (row?.is_default) return { id: null, overridden: Boolean(o) };
  return { id: await liveMenuId(db, key), overridden: Boolean(o) };
}

export async function clearOverride(db, lineUserId) {
  if (lineUserId) await db.run('DELETE FROM richmenu_overrides WHERE line_user_id = ?', lineUserId);
}

/** 發布某個身分時，要換成新選單的人：自動判斷屬於這個身分且沒被手動改走的，加上手動指定成這個身分的 */
export async function usersForIdentity(db, config, identity) {
  const row = (await identityRows(db, config)).find((r) => r.key === identity);
  if (!row || row.is_default) return [];
  const overrides = await db.all('SELECT line_user_id, identity FROM richmenu_overrides');
  const moved = new Set(overrides.map((o) => o.line_user_id));
  const byRule = row.is_system ? await config.usersFor(db, identity) : [];
  const ids = new Set(byRule.map((u) => u.line_user_id).filter((id) => id && !moved.has(id)));
  for (const o of overrides) if (o.identity === identity) ids.add(o.line_user_id);
  return [...ids];
}

/** 後台「指定個人身分」用的搜尋：只列已經綁定 LINE 的人 */
export async function searchPeople(db, config, q) {
  const people = await config.people(db, clean(q));
  const overrides = new Map((await db.all('SELECT line_user_id, identity FROM richmenu_overrides')).map((o) => [o.line_user_id, o.identity]));
  return people.map((p) => ({ lineUserId: p.lineUserId, name: p.name, note: p.note ?? '', ruleIdentity: p.ruleIdentity ?? null, overrideIdentity: overrides.get(p.lineUserId) ?? null }));
}

/** 手動指定某個人的身分（identity 為 null＝改回自動判斷），並馬上把他的選單換過去 */
export async function setOverride(db, env, config, lineUserId, identity, who) {
  const rows = await identityRows(db, config);
  const target = identity ? rows.find((r) => r.key === identity) : null;
  if (identity && !target) throw bad('沒有這個身分', 404);
  const rule = await config.ruleIdentityOf(db, lineUserId);
  if (rule === undefined) throw bad('找不到這個人（要先綁定 LINE）', 404);
  const effective = target?.key ?? rule ?? rows.find((r) => r.is_default)?.key ?? null;
  const effectiveRow = rows.find((r) => r.key === effective);

  // 先換 LINE 上的選單，成功了才寫入資料庫（LINE 失敗就什麼都不變）
  if (env.LINE_CHANNEL_ACCESS_TOKEN) {
    const menuId = effectiveRow && !effectiveRow.is_default ? await liveMenuId(db, effective) : null;
    const r = menuId
      ? await line(env, 'POST', `/user/${encodeURIComponent(lineUserId)}/richmenu/${encodeURIComponent(menuId)}`)
      : await line(env, 'DELETE', `/user/${encodeURIComponent(lineUserId)}/richmenu`);
    if (!r.ok && r.status !== 404) throw lineError('更換這個人的選單', r);
  }
  if (target && target.key !== rule) {
    await db.run(`INSERT INTO richmenu_overrides (line_user_id, identity, updated_by) VALUES (?, ?, ?) ON CONFLICT (line_user_id) DO UPDATE SET identity = excluded.identity, updated_by = excluded.updated_by, updated_at = ${NOW_SQL}`, lineUserId, target.key, who);
  } else {
    await clearOverride(db, lineUserId);
  }
  return { effective };
}
