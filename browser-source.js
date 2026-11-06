'use strict';
// "Browser source" like OBS: renders a web page in headless Chromium on the server (via the DevTools
// protocol) and streams its frames to the studio (screenshot loop; identical frames are skipped). Supports a transparent background (PNG frames),
// custom size, frame rate and injected CSS. Audio from the page is not captured.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const dns = require('dns').promises;
const WebSocket = require('ws');

const MAX_PAGES = Math.max(1, +process.env.BROWSER_SOURCE_MAX || 3);
const ALLOW_PRIVATE = process.env.BROWSER_SOURCE_ALLOW_PRIVATE === '1';   // dev only: lets pages on localhost/LAN load
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };

function findChrome() {
  const names = [process.env.CHROMIUM_PATH, 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome'].filter(Boolean);
  for (const n of names) {
    if (n.includes('/')) { if (fs.existsSync(n)) return n; continue; }
    const r = spawnSync('which', [n]);
    if (r.status === 0) return r.stdout.toString().trim();
  }
  return null;
}

// Whether browser sources can be used on this server, and if not, why (shown to the user).
function status(secretSet) {
  if (!secretSet) return { ok: false, why: 'Browser sources load web pages from your server, so they need STUDIO_SECRET to be set.' };
  if (!findChrome()) return { ok: false, why: 'Chromium was not found on the server. Install it or set CHROMIUM_PATH.' };
  return { ok: true };
}

// Block private/loopback addresses so a page cannot be used to probe your internal network.
const BL = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]
  .forEach(([a, p]) => BL.addSubnet(a, p, 'ipv4'));
// IPv6: loopback/unspecified, IPv4-mapped/compatible, NAT64 and 6to4 (all embed IPv4), unique-local, link-local, multicast
[['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
  .forEach(([a, p]) => BL.addSubnet(a, p, 'ipv6'));
const isPrivate = ip => BL.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
async function checkUrl(u) {
  let url; try { url = new URL(String(u || '')); } catch { throw new Error('That is not a valid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https pages are allowed');
  if (ALLOW_PRIVATE) return url.href;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addrs; try { addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }); } catch { throw new Error('Could not resolve ' + host); }
  if (!addrs.length || addrs.some(a => isPrivate(a.address))) throw new Error('Local and private addresses are blocked');
  return url.href;
}

// ---- one shared headless Chromium, controlled over the DevTools protocol ----
let browserP = null, idleT = null, pages = 0, current = null;

function cdp(b, method, params, sessionId) {
  return new Promise((res, rej) => {
    if (!b.ws || b.ws.readyState !== 1) return rej(new Error('Browser is not running'));
    const id = ++b.seq; b.pending.set(id, { res, rej });
    b.ws.send(JSON.stringify({ id, method, params: params || {}, sessionId }));
  });
}
function onMsg(b, d) {
  let m; try { m = JSON.parse(d); } catch { return; }
  if (m.id) { const p = b.pending.get(m.id); if (p) { b.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } }
  else if (m.sessionId) { const h = b.handlers.get(m.sessionId); if (h) h(m.method, m.params); }
}
function launch() {
  const chrome = findChrome();
  if (!chrome) return Promise.reject(new Error('Chromium was not found on the server. Install it or set CHROMIUM_PATH.'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'els-chrome-'));
  const args = ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + dir, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--disable-dev-shm-usage', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required',
    '--disable-extensions', '--disable-sync', 'about:blank'];
  if (process.env.CHROMIUM_NO_SANDBOX === '1') args.splice(1, 0, '--no-sandbox');
  const proc = spawn(chrome, args, { stdio: 'ignore', detached: true });   // own process group, so the whole tree can be killed
  const b = { proc, dir, seq: 0, pending: new Map(), handlers: new Map(), ws: null };
  const cleanup = () => {
    if (current === b) { current = null; browserP = null; }
    for (const p of b.pending.values()) p.rej(new Error('Browser closed'));
    b.pending.clear();
    for (const h of [...b.handlers.values()]) h('__closed');
    b.handlers.clear();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  proc.on('exit', cleanup); proc.on('error', cleanup);
  return (async () => {
    let info = null; const t0 = Date.now();
    while (Date.now() - t0 < 15000 && proc.exitCode == null) {
      try { const f = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n'); if (f[1]) { info = f; break; } } catch {}
      await sleep(100);
    }
    if (!info) { killTree(b); throw new Error('Chromium did not start'); }
    await new Promise((res, rej) => {
      const ws = new WebSocket('ws://127.0.0.1:' + info[0] + info[1]);
      ws.on('open', () => { b.ws = ws; res(); }); ws.on('error', rej); ws.on('message', d => onMsg(b, d)); ws.on('close', () => killTree(b));
    });
    await cdp(b, 'Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    current = b; return b;
  })();
}
const getBrowser = () => browserP || (browserP = launch().catch(e => { browserP = null; throw e; }));
function killTree(b) {
  try { process.kill(-b.proc.pid, 'SIGKILL'); } catch { try { b.proc.kill('SIGKILL'); } catch {} }
  setTimeout(() => { try { fs.rmSync(b.dir, { recursive: true, force: true }); } catch {} }, 300).unref();
}
function shutdown() { const b = current; browserP = null; current = null; if (b) { killTree(b); try { fs.rmSync(b.dir, { recursive: true, force: true }); } catch {} } }

async function openPage(o, cb) {
  if (pages >= MAX_PAGES) throw new Error('Too many browser sources on the server (max ' + MAX_PAGES + ')');
  const url = await checkUrl(o.url);
  const w = clamp(o.w, 160, 1920, 1280), h = clamp(o.h, 160, 1920, 720), fps = clamp(o.fps, 1, 30, 15);
  const transparent = !!o.transparent, fmt = transparent ? 'png' : 'jpeg';
  const css = typeof o.css === 'string' ? o.css.slice(0, 5000) : '';
  pages++; clearTimeout(idleT);
  let done = false, b = null, sessionId = null, targetId = null, ctxId = null;
  const c = (m, p) => cdp(b, m, p, sessionId).catch(e => { throw new Error(m + ': ' + e.message); });
  const finish = async reason => {
    if (done) return; done = true; pages--;
    if (b && sessionId) { b.handlers.delete(sessionId); try { await cdp(b, 'Target.closeTarget', { targetId }); } catch {} try { await cdp(b, 'Target.disposeBrowserContext', { browserContextId: ctxId }); } catch {} }
    if (pages === 0) idleT = setTimeout(() => { if (pages === 0) shutdown(); }, 60000);
    if (reason && cb.onClose) cb.onClose(reason);
  };
  try {
    b = await getBrowser();
    ({ browserContextId: ctxId } = await cdp(b, 'Target.createBrowserContext', { disposeOnDetach: true }));   // isolated cookies per source
    ({ targetId } = await cdp(b, 'Target.createTarget', { url: 'about:blank', browserContextId: ctxId, newWindow: true }));
    ({ sessionId } = await cdp(b, 'Target.attachToTarget', { targetId, flatten: true }));
    b.handlers.set(sessionId, (method, p) => {
      if (method === 'Page.javascriptDialogOpening') {
        c('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      } else if (method === 'Inspector.targetCrashed' || method === '__closed') finish('The browser page stopped');
    });
    await c('Page.enable'); await c('Inspector.enable');
    await c('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    if (transparent) await c('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    if (css) await c('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){var css=${JSON.stringify(css)};function a(){var s=document.createElement('style');s.textContent=css;(document.head||document.documentElement).appendChild(s)}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',a);else a()})()` });
    await c('Page.navigate', { url });
    await cdp(b, 'Target.activateTarget', { targetId }).catch(() => {}); await c('Page.bringToFront').catch(() => {});
    // Frame loop: screenshot at the chosen rate, skip frames identical to the last one, wait if the client is behind.
    let last = null, fails = 0;
    const tick = async () => {
      if (done) return;
      const t0 = Date.now();
      try {
        const r = await c('Page.captureScreenshot', Object.assign({ format: fmt, fromSurface: true, optimizeForSpeed: true }, transparent ? {} : { quality: 80 }));
        const buf = Buffer.from(r.data, 'base64'); fails = 0;
        if (!last || !buf.equals(last)) { last = buf; await cb.onFrame(buf, fmt); }
      } catch (e) { if (!done && ++fails > 15) return finish('The page stopped responding'); }
      if (!done) setTimeout(tick, Math.max(5, 1000 / fps - (Date.now() - t0)));
    };
    tick();
  } catch (e) { await finish(); throw e; }
  return {
    reload: () => c('Page.reload'),
    navigate: async u => { const nu = await checkUrl(u); await c('Page.navigate', { url: nu }); },
    close: () => finish()
  };
}

// WebSocket protocol: client sends {t:'open',url,w,h,fps,transparent,css} then optional {t:'reload'} / {t:'nav',url}.
// Server sends {t:'opened'} / {t:'error',msg} / {t:'closed'} and binary frames: 1 byte (1=PNG, 2=JPEG) + image data.
function handle(ws, state) {
  const send = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  let page = null, opening = false, closed = false;
  ws.on('message', async d => {
    let m; try { m = JSON.parse(d); } catch { return; }
    if (m.t === 'open' && !page && !opening) {
      if (!state.ok) return send({ t: 'error', msg: state.why });
      opening = true;
      try {
        const p = await openPage(m, {
          onFrame: async (buf, fmt) => {
            if (ws.readyState !== 1) return;
            ws.send(Buffer.concat([Buffer.from([fmt === 'png' ? 1 : 2]), buf]), { binary: true });
            while (ws.bufferedAmount > 2e6 && ws.readyState === 1) await sleep(40);
          },
          onClose: r => send({ t: 'closed', reason: r })
        });
        if (closed) { p.close(); return; }
        page = p; send({ t: 'opened' });
      } catch (e) { send({ t: 'error', msg: e.message }); } finally { opening = false; }
    } else if (m.t === 'reload' && page) page.reload().catch(() => {});
    else if (m.t === 'nav' && page) page.navigate(m.url).catch(e => send({ t: 'error', msg: e.message }));
  });
  ws.on('close', () => { closed = true; if (page) page.close(); });
}

module.exports = { handle, status, openPage, shutdown, checkUrl };
