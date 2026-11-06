'use strict';
// Admin API (no framework needed): mounted at /api/admin. Auth: "Authorization: Bearer <ADMIN_PASSWORD>".
const os = require('os'), keys = require('./keys'), acc = require('./access'), bsrc = require('./browser-source');
const fails = new Map();                                              // ip -> [timestamps]
const limited = ip => { const now = Date.now(), a = (fails.get(ip) || []).filter(t => now - t < 9e5); fails.set(ip, a); return a.length >= 10; };
const body = req => new Promise((res, rej) => { let n = 0, b = ''; req.on('data', d => { n += d.length; if (n > 1e5) { rej(new Error('too big')); req.destroy(); } else b += d; }); req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } }); req.on('error', rej); });
const json = (res, code, o) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(o)); };

async function handle(req, res) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (!acc.ADMIN) return json(res, 503, { error: 'Admin is off. Set ADMIN_PASSWORD on the server.' });
  if (limited(ip)) return json(res, 429, { error: 'Too many wrong attempts. Try again in 15 minutes.' });
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!acc.same(t, acc.ADMIN)) { fails.get(ip).push(Date.now()); return json(res, 401, { error: 'Wrong password' }); }
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/api\/admin/, '').replace(/\/+$/, '') || '/', m = path.split('/').filter(Boolean);
  try {
    if (req.method === 'GET' && path === '/churches') {
      const churches = keys.list().map(c => ({ ...c, live: acc.liveInfo(c.id) }));
      return json(res, 200, { churches, server: { streams: acc.streams(), maxStreams: acc.MAX_STREAMS, load: +os.loadavg()[0].toFixed(2), cores: os.cpus().length, freeMemMB: Math.round(os.freemem() / 1048576), browserSources: bsrc.status(true) } });
    }
    if (req.method === 'GET' && path === '/export') { res.setHeader('content-disposition', 'attachment; filename="els-keys-backup.json"'); res.setHeader('content-type', 'application/json'); return res.end(keys.exportAll()); }
    if (req.method === 'POST' && path === '/churches') return json(res, 201, keys.create(await body(req)));
    if (m[0] === 'churches' && m[1]) {
      const id = m[1];
      if (req.method === 'PATCH' && !m[2]) { const c = keys.update(id, await body(req)); if (!c) return json(res, 404, { error: 'Not found' }); if (c.disabled || (c.expires && c.expires < Date.now())) acc.kick(id); return json(res, 200, c); }
      if (req.method === 'POST' && m[2] === 'reset') { const r = keys.reset(id); if (!r) return json(res, 404, { error: 'Not found' }); acc.kick(id); return json(res, 200, r); }
      if (req.method === 'DELETE' && !m[2]) { acc.kick(id); return json(res, keys.remove(id) ? 200 : 404, { ok: true }); }
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) { json(res, 400, { error: 'Bad request' }); }
}
module.exports = { handle };
