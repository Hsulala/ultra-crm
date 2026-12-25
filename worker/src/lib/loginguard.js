// 後台登入輸錯次數：存在資料庫，Worker 換執行個體也算得到。
// 同一個來源對同一個帳號 15 分鐘內錯 8 次，或對所有帳號合計錯 40 次，就停 15 分鐘；登入成功會清掉那個帳號的次數。
// 讀寫失敗（例如資料表還沒建好）時不擋登入，只留記錄。
const WINDOW_MS = 15 * 60_000;
const PER_ACCOUNT = 8;
const PER_SOURCE = 40;

/** IPv6 一條線路就有一整段（/64）位址可以換，所以只看前四組；IPv4 照原樣 */
function network(ip) {
  const s = String(ip ?? '').slice(0, 64).toLowerCase();
  if (!s.includes(':') || s.includes('.')) return s;
  const [head, tail] = s.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const accountKey = (username) => String(username ?? '').trim().toLowerCase().slice(0, 100);

export function loginKeys(ip, username) {
  const source = network(ip);
  return [
    { key: `${source}|${accountKey(username)}`, limit: PER_ACCOUNT },
    { key: `${source}|*`, limit: PER_SOURCE },
  ];
}

const safe = async (fn, fallback) => {
  try { return await fn(); } catch (error) { console.error('[login] 輸錯次數讀寫失敗：', error?.message ?? error); return fallback; }
};

/** 還要等幾分鐘；沒被鎖回 0 */
export const lockedMinutes = (db, keys, now = Date.now()) => safe(async () => {
  const rows = await db.all('SELECT key, n, since FROM login_fails WHERE key IN (?, ?)', ...keys.map((k) => k.key));
  const left = keys.map(({ key, limit }) => { const r = rows.find((x) => x.key === key); return r && r.n >= limit ? r.since + WINDOW_MS - now : 0; });
  return Math.max(0, Math.ceil(Math.max(...left) / 60_000));
}, 0);

/** 記一次輸錯。滿次數那一刻重新起算，才會真的停滿 15 分鐘；順便清掉一天前的紀錄 */
export const countFail = (db, keys, now = Date.now()) => safe(() => db.batch([
  db.prep('DELETE FROM login_fails WHERE since < ?', [now - 86_400_000]),
  ...keys.map(({ key, limit }) => db.prep(`INSERT INTO login_fails (key, n, since) VALUES (?1, 1, ?2)
    ON CONFLICT (key) DO UPDATE SET n = CASE WHEN ?2 - since >= ?3 THEN 1 ELSE n + 1 END,
      since = CASE WHEN ?2 - since >= ?3 OR n + 1 >= ?4 THEN ?2 ELSE since END`, [key, now, WINDOW_MS, limit])),
]));

/** 登入成功：清掉這個來源對這個帳號的次數 */
export const clearFails = (db, keys) => safe(() => db.run('DELETE FROM login_fails WHERE key = ?', keys[0].key));

/** 店長重設密碼：這個帳號在所有來源的次數都清掉，不用等 15 分鐘 */
export const clearAccount = (db, username) => safe(() => db.run("DELETE FROM login_fails WHERE substr(key, instr(key, '|') + 1) = ?", accountKey(username)));
