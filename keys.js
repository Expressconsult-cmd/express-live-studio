'use strict';
// Church access keys. Stored as SHA-256 hashes in a JSON file (DATA_DIR/keys.json); the plain key is shown once, at creation or reset.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'keys.json'), USAGE = path.join(DIR, 'usage.jsonl');
const TIERS = { 360: 800, 480: 1500, 720: 3500, 1080: 6000 };            // quality -> max video kbps
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';                           // no 0/O/1/I
const sha = k => crypto.createHash('sha256').update(String(k).trim()).digest('hex');
const rid = () => crypto.randomBytes(6).toString('hex');
const clamp = (v, a, b, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };

let db = { churches: [] }, byHash = new Map(), timer = null;
function load() {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch {}
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (!Array.isArray(db.churches)) db = { churches: [] }; } catch { db = { churches: [] }; }
  byHash = new Map(db.churches.map(c => [c.hash, c]));
}
function save() {                                                          // debounced, atomic
  clearTimeout(timer); timer = setTimeout(saveNow, 150);
}
function saveNow() {
  try { const t = FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(db)); fs.renameSync(t, FILE); } catch (e) { console.error('keys: could not save', e.message); }
}
function newKey() { const b = crypto.randomBytes(20); let s = ''; for (let i = 0; i < 20; i++) s += ALPH[b[i] % 32]; return 'ELS-' + s.match(/.{5}/g).join('-'); }

const pub = c => ({ id: c.id, name: c.name, note: c.note, tail: c.tail, maxQ: c.maxQ, maxDest: c.maxDest, bsrc: c.bsrc, expires: c.expires, disabled: c.disabled,
  created: c.created, lastUsed: c.lastUsed, sessions: c.sessions, seconds: c.seconds, recent: c.recent || [] });

function sanitize(c, p) {
  if (p.name !== undefined) c.name = String(p.name).trim().slice(0, 60) || 'Unnamed church';
  if (p.note !== undefined) c.note = String(p.note).slice(0, 200);
  if (p.maxQ !== undefined) c.maxQ = TIERS[p.maxQ] ? +p.maxQ : 720;
  if (p.maxDest !== undefined) c.maxDest = clamp(p.maxDest, 1, 6, 3);
  if (p.bsrc !== undefined) c.bsrc = !!p.bsrc;
  if (p.expires !== undefined) c.expires = p.expires ? clamp(p.expires, 1, 8.64e15, 0) : 0;
  if (p.disabled !== undefined) c.disabled = !!p.disabled;
}
function create(p) {
  const key = newKey(), c = { id: rid(), name: '', note: '', hash: sha(key), tail: key.slice(-5), maxQ: 720, maxDest: 3, bsrc: false, expires: 0, disabled: false,
    created: Date.now(), lastUsed: 0, sessions: 0, seconds: 0, recent: [] };
  sanitize(c, p || {}); if (!c.name) c.name = 'Unnamed church';
  db.churches.push(c); byHash.set(c.hash, c); save(); return { church: pub(c), key };
}
function reset(id) { const c = get(id); if (!c) return null; byHash.delete(c.hash); const key = newKey(); c.hash = sha(key); c.tail = key.slice(-5); byHash.set(c.hash, c); save(); return { church: pub(c), key }; }
function update(id, p) { const c = get(id); if (!c) return null; sanitize(c, p); save(); return pub(c); }
function remove(id) { const c = get(id); if (!c) return false; byHash.delete(c.hash); db.churches = db.churches.filter(x => x !== c); save(); return true; }
const get = id => db.churches.find(c => c.id === id);
const list = () => db.churches.map(pub);
const count = () => db.churches.length;
// -> { church } or { reason: 'invalid' | 'disabled' | 'expired' }
function find(key) {
  const c = key ? byHash.get(sha(key)) : null;
  if (!c) return { reason: 'invalid' };
  if (c.disabled) return { reason: 'disabled' };
  if (c.expires && c.expires < Date.now()) return { reason: 'expired' };
  return { church: c };
}
function usage(id, s) {                                                    // s = { seconds, dests, kbps }
  const c = get(id); if (!c) return;
  c.sessions++; c.seconds += s.seconds; c.lastUsed = Date.now();
  c.recent = [{ at: Date.now(), seconds: s.seconds, dests: s.dests, kbps: s.kbps }, ...(c.recent || [])].slice(0, 10);
  save(); try { fs.appendFileSync(USAGE, JSON.stringify({ t: Date.now(), church: c.id, name: c.name, ...s }) + '\n'); } catch {}
}
const touch = id => { const c = get(id); if (c) { c.lastUsed = Date.now(); save(); } };
const exportAll = () => JSON.stringify(db, null, 1);
function shutdown() { clearTimeout(timer); saveNow(); }

load();
module.exports = { create, reset, update, remove, list, get, count, find, usage, touch, exportAll, shutdown, TIERS, pub };
