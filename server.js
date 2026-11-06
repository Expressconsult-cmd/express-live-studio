// EXPRESS LIVE STUDIO server: static files, WebRTC signaling (/ws), RTMP relay (/ingest).
const express = require('express'), http = require('http'), path = require('path'), crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { WebSocketServer } = require('ws');
const bsrc = require('./browser-source');
const relay = require('./relay');
const keys = require('./keys'), acc = require('./access'), admin = require('./admin');

const PORT = process.env.PORT || 3000;
const SECRET = acc.SECRET;   // optional owner key (always works, no limits). Churches use keys made in /admin.
const MAX_GUESTS = 8;

if (spawnSync('ffmpeg', ['-version']).error) console.warn('WARNING: ffmpeg not found in PATH. The RTMP relay will not work.');
if (!acc.secured()) console.warn('WARNING: no STUDIO_SECRET or ADMIN_PASSWORD set. Anyone who can reach this server can host and relay.');
if (!acc.ADMIN) console.warn('NOTE: ADMIN_PASSWORD is not set, so the /admin page is off and church keys cannot be created.');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (_, r) => r.redirect('/studio.html'));
app.get('/health', (_, r) => r.json({ ok: true }));
app.use('/api/admin', (req, res) => admin.handle(req, res));
app.get('/admin', (_, r) => r.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/me', (req, r) => {                                   // lets the studio show who the key belongs to and what it may do
  const a = acc.check(req.headers['x-els-key']); r.setHeader('cache-control', 'no-store');
  if (!a.ok) return r.status(401).json({ error: a.reason });
  const w = a.who; r.json({ name: w.name, maxQ: w.maxQ, maxDest: w.maxDest, bsrc: !!w.bsrc, expires: w.expires || 0, open: !!a.open });
});
app.get('/config', (_, r) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) iceServers.push({ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  r.json({ iceServers, browserSource: bsrc.status(acc.secured()) });
});

const server = http.createServer(app);
const sig = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
const ing = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
const bsw = new WebSocketServer({ noServer: true, maxPayload: 1 << 16 });
const rooms = new Map();
const send = (w, o) => { if (w && w.readyState === 1) w.send(JSON.stringify(o)); };
const cleanRoom = r => String(r || '').replace(/[^\w-]/g, '').slice(0, 40);

server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x'), key = u.searchParams.get('key') || '';
  try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return sock.destroy(); } catch { return sock.destroy(); }
  const a = acc.check(key);
  if (u.pathname === '/ws') {
    const host = u.searchParams.get('role') === 'host';
    if (host && !a.ok) return sock.destroy();
    sig.handleUpgrade(req, sock, head, ws => { ws.room = cleanRoom(u.searchParams.get('room')); ws.isHost = host; if (host) acc.track(a.who.id, ws, 'host'); sig.emit('connection', ws); });
  } else if (u.pathname === '/ingest') {
    if (!a.ok) return sock.destroy();
    ing.handleUpgrade(req, sock, head, ws => {
      const w = a.who, old = acc.liveOf(w.id);
      if (acc.busy(old.length > 0)) { send(ws, { t: 'error', msg: 'The studio server is full right now. Please try again in a few minutes.' }); return ws.close(); }
      old.forEach(o => { try { send(o, { t: 'error', msg: 'This key started a stream somewhere else, so this one stopped.' }); o.close(); } catch {} });   // a restart replaces the old session
      acc.track(w.id, ws, 'ingest'); acc.startStream(ws);
      relay.handle(ws, w.master ? { onEnd: s => {} } : { maxDest: w.maxDest, maxKbps: keys.TIERS[w.maxQ], maxH: w.maxQ, onEnd: s => keys.usage(w.id, s) });
    });
  } else if (u.pathname === '/bsrc') {
    if (!acc.secured() || !a.ok || !a.who.bsrc) return sock.destroy();   // browser sources need a key that allows them
    bsw.handleUpgrade(req, sock, head, ws => { acc.track(a.who.id, ws, 'bsrc'); bsw.emit('connection', ws); });
  } else sock.destroy();
});
bsw.on('connection', ws => bsrc.handle(ws, bsrc.status(true)));
process.on('exit', () => { bsrc.shutdown(); keys.shutdown(); });
for (const sg of ['SIGINT', 'SIGTERM']) process.on(sg, () => { bsrc.shutdown(); keys.shutdown(); process.exit(0); });

// ---- Signaling: the host (studio) is the hub, guests connect peer-to-peer to the host ----
sig.on('connection', ws => {
  if (!ws.room) return ws.close();
  let R = rooms.get(ws.room);
  if (!R) rooms.set(ws.room, R = { host: null, guests: new Map() });

  if (ws.isHost) {
    if (R.host) R.host.close();
    R.host = ws;
    R.guests.forEach((g, id) => { send(ws, { t: 'guest-join', id, name: g.name }); send(g, { t: 'host-ready' }); });
  } else {
    if (R.guests.size >= MAX_GUESTS) { send(ws, { t: 'full' }); return ws.close(); }
    ws.id = crypto.randomBytes(4).toString('hex'); ws.name = 'Guest';
    R.guests.set(ws.id, ws);
    send(ws, { t: 'welcome', id: ws.id, hostOnline: !!R.host });
    if (R.host) { send(R.host, { t: 'guest-join', id: ws.id, name: ws.name }); send(ws, { t: 'host-ready' }); }
  }

  ws.on('message', d => {
    let m; try { m = JSON.parse(d); } catch { return; }
    if (ws.isHost) {
      const g = R.guests.get(m.to);
      if (g && (m.t === 'answer' || m.t === 'ice' || m.t === 'kick')) send(g, { t: m.t, sdp: m.sdp, candidate: m.candidate });
    } else if (m.t === 'hello') {
      ws.name = String(m.name || 'Guest').slice(0, 30);
      send(R.host, { t: 'guest-name', id: ws.id, name: ws.name });
    } else if (m.t === 'offer' || m.t === 'ice') {
      send(R.host, { t: m.t, from: ws.id, sdp: m.sdp, candidate: m.candidate });
    }
  });

  ws.on('close', () => {
    if (ws.isHost) { if (R.host === ws) { R.host = null; R.guests.forEach(g => send(g, { t: 'host-left' })); } }
    else { R.guests.delete(ws.id); send(R.host, { t: 'guest-left', id: ws.id }); }
    if (!R.host && !R.guests.size) rooms.delete(ws.room);
  });
});

// ---- RTMP relay: adaptive, see relay.js ----

server.listen(PORT, () => console.log(`EXPRESS LIVE STUDIO on http://localhost:${PORT}  (open /studio.html?key=YOUR_SECRET)`));
