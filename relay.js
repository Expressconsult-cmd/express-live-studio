'use strict';
// Adaptive RTMP relay.
//
// The browser cannot change a MediaRecorder's bitrate mid-stream, so it sends the program as a series of WebM
// "segments": every quality change ends one segment and starts the next (new bitrate and/or resolution).
//
//   browser --WebM segment--> [stage A: decode, encode H.264/AAC at the segment's bitrate] --MPEG-TS-->
//                              [stage B (one per broadcast): copy to every destination over RTMP]
//
// Stage A restarts on each segment; stage B never does, so the platform sees one continuous connection
// (a short stall and a resolution change at a switch, never a disconnect).
const { spawn } = require('child_process');

const URL_OK = /^rtmps?:\/\/[\w.\-:\/%?=&@~]+$/;   // refuses tee/shell metacharacters ( | [ ] ' " space )
const clamp = (v, a, b, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const MAX_QUEUE = 24e6;                              // bytes held while one segment hands over to the next

function handle(ws, opts = {}, log = console.log) {   // opts: { maxDest, maxKbps, maxH, onEnd({seconds,dests,kbps}) }
  const send = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  let nDest = 0, peak = 0, A = null, B = null, tB = 0, next = null, queue = [], queued = 0, stopping = false, finished = false, kbps = 0;

  const startB = outs => {
    const tee = outs.map(u => `[f=flv:onfail=ignore]${u}`).join('|');
    B = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'warning', '-fflags', '+nobuffer', '-analyzeduration', '500000', '-probesize', '300000',
      '-f', 'mpegts', '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-tag:v', '7', '-tag:a', '10', '-f', 'tee', tee]);
    B.stdin.on('error', () => {});
    B.stderr.on('data', d => log('[relay B]', d.toString().trim().slice(0, 300)));
    B.on('error', e => { send({ t: 'error', msg: 'ffmpeg failed to start: ' + e.message }); finish(1); });
    B.on('close', code => finish(code));
  };

  const startA = p => {
    kbps = p.kbps;
    const k = p.kbps;
    const a = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'warning', '-fflags', '+genpts', '-analyzeduration', '1000000', '-probesize', '1000000', '-i', 'pipe:0',
      '-map', '0:v:0', '-map', '0:a:0?', '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high',
      '-pix_fmt', 'yuv420p', ...(opts.maxH ? ['-vf', `scale=-2:'min(ih,${opts.maxH})'`] : []), '-b:v', k + 'k', '-maxrate', k + 'k', '-bufsize', 2 * k + 'k', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', '-f', 'mpegts', '-mpegts_flags', '+resend_headers', '-muxdelay', '0', '-flush_packets', '1', '-output_ts_offset', ((Date.now() - tB) / 1000).toFixed(3), 'pipe:1']);   // segments keep one continuous timeline
    A = a; a.ending = false;
    a.stdin.on('error', () => {});
    a.stdout.on('data', d => { if (B && B.stdin.writable) B.stdin.write(d); });
    a.stderr.on('data', d => log('[relay A]', d.toString().trim().slice(0, 300)));
    a.on('error', e => { send({ t: 'error', msg: 'ffmpeg failed to start: ' + e.message }); finish(1); });
    a.on('close', () => {
      if (A === a) A = null;
      if (next && !stopping) { const p2 = next; next = null; startA(p2); flush(); }
      else if (stopping && B) B.stdin.end();
    });
    send({ t: 'segment', kbps: k });
  };

  const flush = () => { while (queue.length && A && !A.ending) { const b = queue.shift(); queued -= b.length; A.stdin.write(b); } };

  const finish = code => {
    if (finished) return; finished = true;
    for (const p of [A, B]) if (p) { try { p.stdin.end(); } catch {} setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 4000).unref(); }
    if (tB && opts.onEnd) { try { opts.onEnd({ seconds: Math.round((Date.now() - tB) / 1000), dests: nDest, kbps: peak }); } catch {} }
    send({ t: 'ended', code }); try { ws.close(); } catch {}
  };

  ws.on('message', (d, isBin) => {
    if (isBin) {
      if (stopping) return;
      if (A && !A.ending && !next) { if (A.stdin.writable && A.stdin.writableLength < 20e6) A.stdin.write(d); }
      else if (queued + d.length < MAX_QUEUE) { queue.push(d); queued += d.length; }
      return;
    }
    let m; try { m = JSON.parse(d); } catch { return; }
    if (m.t === 'start' && !B) {
      const outs = (Array.isArray(m.dest) ? m.dest : []).slice(0, Math.min(6, opts.maxDest || 6))
        .map(x => String(x.url || '').trim().replace(/\/+$/, '') + (x.key ? '/' + String(x.key).trim() : '')).filter(u => URL_OK.test(u));
      if (!outs.length) return send({ t: 'error', msg: 'No valid RTMP destinations' });
      tB = Date.now(); nDest = outs.length; startB(outs); send({ t: 'started', n: outs.length });
    } else if (m.t === 'seg' && B && !stopping) {
      const p = { kbps: clamp(m.kbps, 400, Math.min(9000, opts.maxKbps || 9000), 3000) }; peak = Math.max(peak, p.kbps);
      if (!A) startA(p);
      else { next = p; A.ending = true; try { A.stdin.end(); } catch {} }   // chunks arriving now wait in `queue` until the old segment has flushed
    } else if (m.t === 'stop') {
      stopping = true; next = null;
      if (A) { A.ending = true; try { A.stdin.end(); } catch {} } else if (B) B.stdin.end();
    }
  });
  ws.on('close', () => {
    stopping = true; next = null;
    if (A) { A.ending = true; try { A.stdin.end(); } catch {} } else if (B) { try { B.stdin.end(); } catch {} }
    for (const p of [A, B]) if (p) setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 6000).unref();
  });
}

module.exports = { handle, URL_OK };
