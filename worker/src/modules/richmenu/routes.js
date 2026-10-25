// 圖文選單管理的後台路由。掛在 /admin/richmenu，只有「店長」與「超級管理者」能用；功能沒開（FEATURES 沒有 richmenu）就一律 404。
import { Hono } from 'hono';
import { requireRole } from '../../lib/auth.js';
import { featureOn } from '../../lib/features.js';
import { HttpError, readJson } from '../../lib/http.js';
import { render } from '../../render.js';
import { layoutsForClient } from './layouts.js';
import { discardDraft, getEditable, imageOf, overview, publish, restorePrevious, saveDraft } from './service.js';

export function richMenuRoutes(config) {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!featureOn(c.env, 'richmenu')) throw new HttpError(404, 'Not Found');
    await next();
  });

  app.get('/page', async (c) => {
    const user = await requireRole(c, 'manager');
    const menus = await overview(c.get('db'), config);
    return render(c, 'admin/richmenu.html', {
      current_user: user, active: 'richmenu', menus,
      client: { layouts: layoutsForClient(), presets: config.presets.map(({ key, label }) => ({ key, label })) },
    });
  });

  app.get('/image/:id', async (c) => {
    await requireRole(c, 'manager');
    const { bytes, type } = await imageOf(c.get('db'), Number(c.req.param('id')));
    return new Response(bytes, { headers: { 'content-type': type, 'cache-control': 'private, max-age=3600' } });
  });

  app.get('/api/:identity', async (c) => {
    await requireRole(c, 'manager');
    return c.json(await getEditable(c.get('db'), config, c.req.param('identity')));
  });

  app.post('/api/:identity/draft', async (c) => {
    await requireRole(c, 'manager');
    const body = await readJson(c);
    if (!body || typeof body !== 'object') throw new HttpError(400, '內容有誤');
    return c.json(await saveDraft(c.get('db'), config, c.req.param('identity'), body));
  });

  app.post('/api/:identity/publish', async (c) => {
    const user = await requireRole(c, 'manager');
    return c.json(await publish(c.get('db'), c.env, config, c.req.param('identity'), user.username));
  });

  app.post('/api/:identity/restore', async (c) => {
    const user = await requireRole(c, 'manager');
    return c.json(await restorePrevious(c.get('db'), c.env, config, c.req.param('identity'), user.username));
  });

  app.post('/api/:identity/discard', async (c) => {
    await requireRole(c, 'manager');
    await discardDraft(c.get('db'), c.req.param('identity'));
    return c.json(await getEditable(c.get('db'), config, c.req.param('identity')));
  });

  return app;
}
