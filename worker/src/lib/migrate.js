// 上線後自動套用資料庫變更（D1 migrations），不需要另外執行 `wrangler d1 migrations apply`。
// - 用跟 wrangler 同一張紀錄表 d1_migrations（name＝檔名），兩種方式可以混用、不會重複套用
// - 只在正式網址和每日排程套用；*.workers.dev（含還沒合併分支的預覽網址）不套用，避免預覽版改到正式資料庫
// - 只套用比「最後一個已套用」更新的檔案；比較舊卻沒有紀錄的檔案不自動補（不正常，記錄錯誤請人處理）
// - 每個檔案的所有指令和它的紀錄放在同一個 batch：D1 的 batch 是交易，整批成功或整批不做
// - 多個執行個體同時套用時，後到的會失敗（欄位已存在），重新讀紀錄表確認已經套用就繼續
import { MIGRATIONS } from '../migrations.gen.js';

export const MIGRATIONS_TABLE = 'd1_migrations';

/**
 * 把一個 .sql 檔拆成一條一條指令（D1 的 batch 一次只能放一條）：
 * 字串、識別字、註解裡的分號不拆；CREATE TRIGGER 到 END 為止算一條；只有註解的段落略過。
 * 指令裡的註解保留原樣，存進資料庫的結構定義跟 wrangler 套用的一模一樣。
 */
export function splitSql(sql) {
  const out = [];
  let cur = '';  // 原文（含註解）
  let code = ''; // 去掉註解的部分：判斷是不是空段落、是不是 CREATE TRIGGER
  let quote = null; // ' " ` 或 [
  const push = () => { if (code.trim()) out.push(cur.trim()); cur = ''; code = ''; };
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      cur += ch; code += ch;
      if (ch === (quote === '[' ? ']' : quote)) {
        if (quote !== '[' && next === quote) { cur += next; code += next; i++; } // '' "" `` 是跳脫，不是結束
        else quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      cur += sql.slice(i, stop); code += ' ';
      i = stop - 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      cur += sql.slice(i, stop); code += ' ';
      i = stop - 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') { quote = ch; cur += ch; code += ch; continue; }
    if (ch === ';') {
      const trigger = /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(code);
      if (trigger && !/\bEND\s*$/i.test(code)) { cur += ch; code += ch; continue; }
      push();
      continue;
    }
    cur += ch; code += ch;
  }
  push();
  return out;
}

/** 還沒套用的資料庫變更。tracked＝資料庫有沒有紀錄表（沒有就不知道狀態，什麼都不做） */
export async function pendingMigrations(binding, migrations = MIGRATIONS) {
  const table = await binding.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").bind(MIGRATIONS_TABLE).first();
  if (!table) return { tracked: false, pending: [], skipped: [] };
  const rows = (await binding.prepare(`SELECT name FROM ${MIGRATIONS_TABLE}`).all()).results ?? [];
  const applied = new Set(rows.map((r) => r.name));
  const latest = [...applied].sort().pop() ?? '';
  const missing = migrations.filter((m) => !applied.has(m.name));
  return { tracked: true, pending: missing.filter((m) => m.name > latest), skipped: missing.filter((m) => m.name <= latest) };
}

/** 依序套用還沒套用的資料庫變更；有一個失敗就停下來（後面的通常依賴前面的） */
export async function applyMigrations(binding, { migrations = MIGRATIONS, log = console } = {}) {
  const { tracked, pending, skipped } = await pendingMigrations(binding, migrations);
  if (skipped.length) log.error(`[migrate] 這些比較舊的資料庫變更沒有套用紀錄，不會自動補，請人工確認：${skipped.map((m) => m.name).join(', ')}`);
  const applied = [];
  for (const m of pending) {
    const statements = splitSql(m.sql).map((s) => binding.prepare(s));
    statements.push(binding.prepare(`INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES (?)`).bind(m.name));
    try {
      await binding.batch(statements);
      applied.push(m.name);
      log.log(`[migrate] 已套用資料庫變更 ${m.name}`);
    } catch (error) {
      // 可能是另一個執行個體剛好也在套用：紀錄表有這筆就算完成
      const done = await binding.prepare(`SELECT 1 AS ok FROM ${MIGRATIONS_TABLE} WHERE name = ?`).bind(m.name).first();
      if (!done) throw new Error(`資料庫變更 ${m.name} 套用失敗：${error?.message ?? error}`);
    }
  }
  return { tracked, applied, skipped: skipped.map((m) => m.name) };
}

/** 正式網址才自動套用（*.workers.dev 是預覽／測試網址） */
export const autoMigrateHost = (hostname) => !/\.workers\.dev$/i.test(hostname);

const RETRY_MS = 60_000;
let ready = null;
let failedAt = 0;

/** 每個執行個體處理第一個請求前跑一次。失敗不擋請求（記錄錯誤），1 分鐘後的請求再試 */
export function ensureSchema(binding, { log = console, migrations = MIGRATIONS } = {}) {
  if (ready) return ready;
  if (failedAt && Date.now() - failedAt < RETRY_MS) return Promise.resolve(null);
  ready = applyMigrations(binding, { log, migrations }).catch((error) => {
    log.error('[migrate]', error?.message ?? error);
    ready = null;
    failedAt = Date.now();
    return null;
  });
  return ready;
}

/** 測試用：清掉「已經檢查過」的狀態 */
export function resetSchemaState() { ready = null; failedAt = 0; }
