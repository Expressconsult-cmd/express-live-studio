'use strict';
// Who may use the studio, and what they are allowed to do. Tracks live connections so a disabled church is cut off at once.
const crypto = require('crypto'), keys = require('./keys');
const SECRET = process.env.STUDIO_SECRET || '', ADMIN = process.env.ADMIN_PASSWORD || '';
const MAX_STREAMS = parseInt(process.env.MAX_STREAMS || '0', 10) || 0;
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const open = () => !SECRET && !ADMIN && !keys.count();               // nothing configured at all: development mode

const MASTER = { name: 'Owner', maxQ: 1080, maxDest: 6, bsrc: true, master: true };
function check(key) {
  key = String(key || '').trim();
  if (open()) return { ok: true, who: MASTER, open: true };
  if (SECRET && key && same(key, SECRET)) return { ok: true, who: MASTER };
  if (!key) return { ok: false, reason: 'missing' };
  const r = keys.find(key);
  return r.church ? { ok: true, who: { ...keys.pub(r.church), master: false } } : { ok: false, reason: r.reason };
}
const secured = () => !open();

const conns = new Map();                                              // churchId -> Set<{ws, kind}>
function track(id, ws, kind) {
  if (!id) return () => {};
  let s = conns.get(id); if (!s) conns.set(id, s = new Set());
  const e = { ws, kind }; s.add(e); const off = () => { s.delete(e); if (!s.size) conns.delete(id); };
  ws.on('close', off); return off;
}
const kick = id => { for (const e of [...(conns.get(id) || [])]) { try { e.ws.close(4001, 'key disabled'); } catch {} } };
const liveOf = id => [...(conns.get(id) || [])].filter(e => e.kind === 'ingest').map(e => e.ws);
let ingests = 0;
const streams = () => ingests;
function startStream(ws) { ingests++; ws.on('close', () => { ingests--; }); }
const busy = replacing => MAX_STREAMS > 0 && ingests - (replacing ? 1 : 0) >= MAX_STREAMS;
const liveInfo = id => { const l = liveOf(id); return l.length ? { since: l[0].since || 0, kbps: l[0].kbps || 0 } : null; };

module.exports = { check, secured, track, kick, liveOf, liveInfo, streams, startStream, busy, same, ADMIN, SECRET, MAX_STREAMS };
