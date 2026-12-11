// 把 migrations/*.sql 打包成 src/migrations.gen.js，讓 Worker 上線後自己套用還沒套用的資料庫變更（src/lib/migrate.js）。
// 檔名順序＝套用順序（跟 wrangler d1 migrations apply 一樣）。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dir = join(root, 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const items = files.map((name) => `  { name: ${JSON.stringify(name)}, sql: ${JSON.stringify(readFileSync(join(dir, name), 'utf8'))} },`);
writeFileSync(join(root, 'src', 'migrations.gen.js'), `// 自動產生（scripts/build-migrations.mjs），不要手動修改\nexport const MIGRATIONS = [\n${items.join('\n')}\n];\n`);
console.log(`已打包 ${files.length} 個資料庫變更`);
