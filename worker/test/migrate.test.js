// 上線後自動套用資料庫變更（src/lib/migrate.js）的自動測試。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { app } from '../src/index.js';
import { createSqliteBinding } from './sqlite-d1.js';
import { migrationsSql } from '../scripts/import-backup.mjs';
import { MIGRATIONS } from '../src/migrations.gen.js';
import { applyMigrations, autoMigrateHost, ensureSchema, resetSchemaState, splitSql } from '../src/lib/migrate.js';

const quiet = { log() {}, error() {} };
// wrangler d1 migrations apply 建的紀錄表（照抄 wrangler 的寫法）
const WRANGLER_TABLE = `CREATE TABLE IF NOT EXISTS d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`;

/** 模擬正式資料庫：前 n 個資料庫變更是用 wrangler 套用的（整份 SQL＋一筆紀錄） */
function wranglerDb(n) {
  const binding = createSqliteBinding();
  binding.sqlite.exec(WRANGLER_TABLE);
  for (const m of MIGRATIONS.slice(0, n)) binding.sqlite.exec(`${m.sql}\nINSERT INTO d1_migrations (name) values ('${m.name}');`);
  return binding;
}
const schema = (binding) => binding.sqlite.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations') ORDER BY type, name").all();
const recorded = (binding) => binding.sqlite.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r) => r.name);
const fullSchema = () => { const b = createSqliteBinding(); b.sqlite.exec(migrationsSql()); return schema(b); };
const LAST_DEPLOYED = 12; // 0012 以前的都已經在正式資料庫上（用 wrangler 套用的）

test('拆指令：字串、註解裡的分號不會拆錯；只有註解的段落略過；CREATE TRIGGER 整段算一條', () => {
  const sql = `-- 註解; 不是指令
CREATE TABLE a (x TEXT DEFAULT 'a;b', y TEXT DEFAULT 'it''s -- ok');
/* 區塊;註解 */ INSERT INTO a (x) VALUES ('q;'); ;
CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET y = 'z;'; DELETE FROM a WHERE 0; END;
CREATE TABLE "b;c" ("col;name" TEXT) -- 最後一條沒有分號
-- 只有註解的結尾`;
  const parts = splitSql(sql);
  assert.equal(parts.length, 4);
  assert.equal(parts[0], "-- 註解; 不是指令\nCREATE TABLE a (x TEXT DEFAULT 'a;b', y TEXT DEFAULT 'it''s -- ok')");
  assert.equal(parts[1], "/* 區塊;註解 */ INSERT INTO a (x) VALUES ('q;')");
  assert.match(parts[2], /^CREATE TRIGGER t[\s\S]*DELETE FROM a WHERE 0; END$/);
  assert.match(parts[3], /^CREATE TABLE "b;c" \("col;name" TEXT\) -- 最後一條沒有分號\n-- 只有註解的結尾$/);
  // 拆出來的指令 SQLite 都吃得下
  const db = createSqliteBinding();
  for (const s of parts) db.sqlite.exec(s);
});

test('打包的資料庫變更＝migrations 資料夾的檔案；一條一條套用的結果跟整份執行完全一樣', () => {
  const files = readdirSync(join(import.meta.dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  assert.deepEqual(MIGRATIONS.map((m) => m.name), files);
  const b = createSqliteBinding();
  for (const m of MIGRATIONS) for (const s of splitSql(m.sql)) b.sqlite.exec(s);
  assert.deepEqual(schema(b), fullSchema());
});

test('正式資料庫（wrangler 套用到 0012）：自動補上之後的變更、資料保留；再跑一次不會重複', async () => {
  const db = wranglerDb(LAST_DEPLOYED);
  db.sqlite.exec("INSERT INTO members (member_no, name, role) VALUES ('UF0001', '甲會員', 'student')");
  const r = await applyMigrations(db, { log: quiet });
  const expected = MIGRATIONS.slice(LAST_DEPLOYED).map((m) => m.name);
  assert.ok(expected.includes('0013_admin_line_login.sql') && expected.includes('0014_member_profile_leave.sql'));
  assert.deepEqual(r.applied, expected);
  assert.deepEqual(recorded(db), MIGRATIONS.map((m) => m.name));
  assert.deepEqual(schema(db), fullSchema());
  assert.deepEqual(db.sqlite.prepare('SELECT name, phone FROM members').all().map((x) => ({ ...x })), [{ name: '甲會員', phone: null }]);
  assert.deepEqual((await applyMigrations(db, { log: quiet })).applied, []);
});

test('沒有紀錄表（不知道資料庫狀態）就什麼都不做；比較舊卻沒紀錄的變更不自動補，並記錄錯誤', async () => {
  const plain = createSqliteBinding();
  plain.sqlite.exec(migrationsSql());
  assert.deepEqual(await applyMigrations(plain, { log: quiet }), { tracked: false, applied: [], skipped: [] });

  const db = wranglerDb(LAST_DEPLOYED);
  db.sqlite.exec("DELETE FROM d1_migrations WHERE name = '0005_richmenu_identities.sql'");
  const errors = [];
  const r = await applyMigrations(db, { log: { log() {}, error: (m) => errors.push(m) } });
  assert.deepEqual(r.skipped, ['0005_richmenu_identities.sql']);
  assert.deepEqual(r.applied, MIGRATIONS.slice(LAST_DEPLOYED).map((m) => m.name));
  assert.match(errors.join('\n'), /0005_richmenu_identities\.sql/);
});

test('兩個執行個體同時套用：不會出錯，每個變更只做一次', async () => {
  const db = wranglerDb(LAST_DEPLOYED);
  const results = await Promise.all([applyMigrations(db, { log: quiet }), applyMigrations(db, { log: quiet }), applyMigrations(db, { log: quiet })]);
  assert.deepEqual(results.flatMap((r) => r.applied).sort(), MIGRATIONS.slice(LAST_DEPLOYED).map((m) => m.name).sort());
  assert.deepEqual(recorded(db), MIGRATIONS.map((m) => m.name));
  assert.deepEqual(schema(db), fullSchema());
});

test('變更寫錯：整批還原、不留半套；自動套用失敗不會讓網站掛掉', async () => {
  const db = wranglerDb(MIGRATIONS.length);
  const bad = [...MIGRATIONS, { name: '9999_bad.sql', sql: 'CREATE TABLE half_done (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;' }];
  await assert.rejects(applyMigrations(db, { migrations: bad, log: quiet }), /9999_bad\.sql/);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'half_done'").get().n, 0);
  assert.equal(recorded(db).includes('9999_bad.sql'), false);
  resetSchemaState();
  try {
    assert.equal(await ensureSchema(db, { migrations: bad, log: quiet }), null);
  } finally { resetSchemaState(); }
});

test('上線後第一個請求自動套用；預覽網址（*.workers.dev）不會動到正式資料庫', async () => {
  assert.equal(autoMigrateHost('ultra.kulalab.app'), true);
  assert.equal(autoMigrateHost('localhost'), true);
  assert.equal(autoMigrateHost('ultra-crm.lala.workers.dev'), false);
  assert.equal(autoMigrateHost('abc123-ultra-crm.lala.workers.dev'), false);
  resetSchemaState();
  try {
    const db = wranglerDb(LAST_DEPLOYED);
    const env = { DB: db, SESSION_SECRET_KEY: 's'.repeat(40) };
    assert.equal((await app.fetch(new Request('https://abc123-ultra-crm.lala.workers.dev/healthz'), env)).status, 200);
    assert.equal(recorded(db).length, LAST_DEPLOYED);
    assert.equal((await app.fetch(new Request('https://ultra.kulalab.app/healthz'), env)).status, 200);
    assert.deepEqual(recorded(db), MIGRATIONS.map((m) => m.name));
    assert.deepEqual(schema(db), fullSchema());
  } finally { resetSchemaState(); }
});
