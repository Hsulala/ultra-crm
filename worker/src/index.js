// Ultra Fitness CRM：Cloudflare Workers 入口（對應原本 app/main.py）。
// 靜態檔（/static、/liff）由 Cloudflare 直接提供；其餘交給這裡。
import { Hono } from 'hono';
import { wrap } from './lib/db.js';
import { HttpError } from './lib/http.js';
import { admin, dashboard } from './routes/admin.js';
import { internal, lineWebhook, liff } from './routes/liff.js';
import { remote } from './routes/remote.js';
import { richMenuRoutes } from './modules/richmenu/routes.js';
import { richMenuConfig } from './richmenu.config.js';
import { checkinRoutes } from './routes/checkin.js';
import { inbodyAdmin, inbodyFiles } from './routes/inbody.js';
import { bootstrapAdmin } from './services/people.js';
import { autoMigrateHost, ensureSchema } from './lib/migrate.js';

const app = new Hono({ strict: true });
let bootstrapped = false;

app.use('*', async (c, next) => {
  if (!c.env.SESSION_SECRET_KEY || c.env.SESSION_SECRET_KEY.length < 32) {
    return c.text('設定有誤：SESSION_SECRET_KEY 至少需要 32 個字元（Worker secret）', 500);
  }
  // 上線後第一個請求：自動套用還沒套用的資料庫變更（預覽網址 *.workers.dev 不套用）
  if (autoMigrateHost(new URL(c.req.url).hostname)) await ensureSchema(c.env.DB);
  const db = wrap(c.env.DB);
  c.set('db', db);
  if (!bootstrapped) { await bootstrapAdmin(db, c.env); bootstrapped = true; }
  return next();
});

app.get('/healthz', (c) => c.json({ status: 'ok' }));
// 首頁直接進後台（原本 Railway 版首頁也是 404，正式網址打開就該看到登入頁）
app.get('/', (c) => c.redirect(`${new URL(c.req.url).origin}/admin/`, 302));
// FastAPI 的 redirect_slashes：/admin → /admin/
app.get('/admin', (c) => { const u = new URL(c.req.url); return c.redirect(`${u.origin}/admin/${u.search}`, 307); });
app.get('/admin/', dashboard);
// 可選功能：圖文選單管理（wrangler.jsonc 的 FEATURES 有 richmenu 才會啟用）
app.route('/admin/richmenu', richMenuRoutes(richMenuConfig));
app.route('/admin/checkin', checkinRoutes);
app.route('/admin/inbody', inbodyAdmin);
app.route('/admin', admin);
app.route('/api/liff', liff);
app.route('/files', inbodyFiles);
app.route('/api/remote', remote);
app.route('/line', lineWebhook);
app.route('/internal', internal);

app.notFound((c) => c.json({ detail: 'Not Found' }, 404));
app.onError((error, c) => {
  if (error instanceof HttpError) {
    return c.json({ detail: error.detail }, error.status, error.headers);
  }
  console.error(error);
  return c.text('Internal Server Error', 500);
});

// 每天台北 00:10（UTC 16:10）：會籍到期的會員自動解除綁定
async function scheduled(event, env, ctx) {
  const { wrap } = await import('./lib/db.js');
  const { unbindExpiredMemberships } = await import('./services/people.js');
  const { taipeiToday } = await import('./lib/time.js');
  ctx.waitUntil(ensureSchema(env.DB).then(() => unbindExpiredMemberships(wrap(env.DB), env, taipeiToday())));
}

export default { fetch: app.fetch, scheduled };
export { app };
