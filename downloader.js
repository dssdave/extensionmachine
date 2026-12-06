// HLS downloader: parallel, resumable (IndexedDB), retries, quality + separate audio, pause/cancel.
const q = new URLSearchParams(location.search);
const SRC = q.get('u'), AUD_FORCE = q.get('a') || '', REF = q.get('ref') || '', NAME = q.get('name') || 'video';
const WANT_BW = +q.get('bw') || 0, LIMIT = +q.get('limit') || 0;
let STATE = 'run';            // run | paused | cancelled
const ctl = new AbortController();
const $ = id => document.getElementById(id);
const status = (t, p) => { $('t').textContent = t; if (p != null) $('fill').style.width = p + '%'; };
const note = t => { $('note').textContent = t || ''; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── IndexedDB (segments survive tab close / crash, so a restart resumes) ──
let _db;
const db = () => _db || (_db = new Promise((res, rej) => {
  const r = indexedDB.open('emdl', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('seg'); r.result.createObjectStore('meta'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
}));
const tx = async (store, mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined); t.onerror = () => rej(t.error); }); };
const idbPut = (k, v) => tx('seg', 'readwrite', s => s.put(v, k));
const idbGet = k => tx('seg', 'readonly', s => s.get(k));
const idbKeys = prefix => tx('seg', 'readonly', s => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '￿')));
async function purgeOld() {
  const d = await db(); const metas = await tx('meta', 'readonly', s => s.getAll()); const keys = await tx('meta', 'readonly', s => s.getAllKeys());
  for (let i = 0; i < keys.length; i++) if (Date.now() - metas[i] > 2 * 864e5) await purge(keys[i]);
}
async function purge(base) {
  const ks = await idbKeys(base);
  const d = await db();
  await new Promise(res => { const t = d.transaction(['seg', 'meta'], 'readwrite'); ks.forEach(k => t.objectStore('seg').delete(k)); t.objectStore('meta').delete(base); t.oncomplete = res; t.onerror = res; });
}

// ── Network ──
async function setReferer() {
  try {
    const tab = await chrome.tabs.getCurrent(); const hdrs = [];
    if (REF) { hdrs.push({ header: 'referer', operation: 'set', value: REF }); hdrs.push({ header: 'origin', operation: 'set', value: new URL(REF).origin }); }
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [9001], addRules: [{ id: 9001, priority: 1, action: { type: 'modifyHeaders', requestHeaders: hdrs }, condition: { tabIds: [tab.id], resourceTypes: ['xmlhttprequest'] } }] });
  } catch (e) {}
}
const get = async (u, buf) => {
  const r = await fetch(u, { credentials: 'include', signal: ctl.signal });
  if (!r.ok) throw new Error(r.status + ' ' + u);
  return buf ? r.arrayBuffer() : r.text();
};
const abs = (u, base) => new URL(u, base).href;
const noQuery = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u; } };
const attrs = l => { const o = {}; l.replace(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, (_, k, v) => { o[k] = v.replace(/^"|"$/g, ''); }); return o; };

function parseMaster(txt, base) {
  const lines = txt.split('\n').map(s => s.trim()), variants = [], media = [];
  lines.forEach((l, i) => {
    if (l.startsWith('#EXT-X-STREAM-INF')) {
      const a = attrs(l.slice(l.indexOf(':') + 1)); const next = lines.slice(i + 1).find(x => x && x[0] !== '#');
      if (next) variants.push({ url: abs(next, base), bw: +a.BANDWIDTH || 0, res: a.RESOLUTION || '', audio: a.AUDIO || '' });
    } else if (l.startsWith('#EXT-X-MEDIA') && /TYPE=AUDIO/.test(l)) {
      const a = attrs(l.slice(l.indexOf(':') + 1)); if (a.URI) media.push({ group: a['GROUP-ID'], url: abs(a.URI, base), def: a.DEFAULT === 'YES' });
    }
  });
  return { variants, media };
}

async function loadTrack(plUrl) {
  const txt = await get(plUrl);
  const lines = txt.split('\n').map(s => s.trim()).filter(Boolean);
  let key = null, mapUrl = null, seq = 0; const segs = [];
  const ms = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(txt); if (ms) seq = +ms[1];
  for (const l of lines) {
    if (l.startsWith('#EXT-X-KEY')) {
      if (/METHOD=AES-128/.test(l)) key = { uri: abs(/URI="([^"]+)"/.exec(l)[1], plUrl), iv: (/IV=0x([0-9a-f]+)/i.exec(l) || [])[1] || null };
      else if (/METHOD=NONE/.test(l)) key = null;
      else if (/METHOD=/.test(l)) throw new Error('This stream uses DRM encryption and cannot be downloaded.');
    } else if (l.startsWith('#EXT-X-MAP')) mapUrl = abs(/URI="([^"]+)"/.exec(l)[1], plUrl);
    else if (l[0] !== '#') segs.push({ url: abs(l, plUrl), key, seq: seq++ });
  }
  let list = segs; if (LIMIT) list = list.slice(0, LIMIT);
  if (!list.length) throw new Error('No segments found.');
  const items = []; if (mapUrl) items.push({ url: mapUrl, key: null, seq: 0 });
  list.forEach(s => items.push(s));
  return { items, fmp4: !!mapUrl || /\.(m4s|mp4)(\?|$)/i.test(list[0].url) };
}

const keyCache = {};
const getKey = async k => keyCache[k.uri] || (keyCache[k.uri] = (async () => crypto.subtle.importKey('raw', await get(k.uri, true), 'AES-CBC', false, ['decrypt']))());

// Download all missing items of a track into IndexedDB. Returns array of failed indexes.
async function fillTrack(base, track, onProg) {
  const have = new Set((await idbKeys(base)).map(k => +k.slice(base.length)));
  const todo = []; track.items.forEach((_, i) => { if (!have.has(i)) todo.push(i); });
  onProg(track.items.length - todo.length, 0);
  let done = 0, p = 0; const failed = [];
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (p < todo.length && STATE === 'run') {
      const i = todo[p++], it = track.items[i];
      let ok = false;
      for (let t = 0; t < 4 && STATE === 'run'; t++) {
        try {
          let buf = await get(it.url, true);
          if (it.key) {
            const iv = new Uint8Array(16);
            if (it.key.iv) { const h = it.key.iv.padStart(32, '0'); for (let j = 0; j < 16; j++) iv[j] = parseInt(h.substr(j * 2, 2), 16); }
            else new DataView(iv.buffer).setUint32(12, it.seq);
            buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, await getKey(it.key), buf);
          }
          await idbPut(base + i, new Blob([buf])); ok = true; break;
        } catch (e) { if (STATE !== 'run') return; await sleep(400 * (t + 1)); }
      }
      if (ok) onProg(null, ++done); else failed.push(i);
    }
  }));
  return failed;
}

const waitRetry = () => new Promise(res => { $('retry').style.display = 'inline-block'; $('retry').onclick = () => { $('retry').style.display = 'none'; res(); }; });

async function ensureTrack(base, track, label, offsetPct, spanPct) {
  await tx('meta', 'readwrite', s => s.put(Date.now(), base));
  for (;;) {
    const failed = await fillTrack(base, track, (have, done) => {
      if (have != null) track._have = have; if (done != null) track._done = done;
      const n = (track._have || 0) + (track._done || 0);
      status(`${label}: ${n}/${track.items.length}`, offsetPct + spanPct * n / track.items.length);
    });
    if (STATE !== 'run') return false;
    if (!failed.length) return true;
    status(`${failed.length} pieces failed (network). Click Retry, nothing is lost.`);
    await waitRetry();
  }
}

async function collect(base, track) {
  const parts = [];
  for (let i = 0; i < track.items.length; i++) parts.push(await idbGet(base + i));
  return parts;
}
function saveBlob(blob, fname) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname;
  document.body.appendChild(a); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function main() {
  await setReferer();
  purgeOld().catch(() => {});
  status('Reading playlist…');
  let vUrl = SRC, aUrl = AUD_FORCE;
  const first = await get(SRC);
  if (/#EXT-X-STREAM-INF/.test(first)) {
    const m = parseMaster(first, SRC);
    const v = m.variants.slice().sort((a, b) => Math.abs(a.bw - (WANT_BW || 1e12)) - Math.abs(b.bw - (WANT_BW || 1e12)))[0];
    vUrl = v.url;
    const grp = m.media.filter(x => x.group === v.audio);
    if (!aUrl && grp.length) aUrl = (grp.find(x => x.def) || grp[0]).url;
  }
  const vTrack = await loadTrack(vUrl);
  const aTrack = aUrl ? await loadTrack(aUrl) : null;
  const vBase = noQuery(vUrl) + '|v|', aBase = aUrl ? noQuery(aUrl) + '|a|' : '';
  window.__bases = [vBase, aBase].filter(Boolean);
  const span = aTrack ? 50 : 100;
  if (!(await ensureTrack(vBase, vTrack, aTrack ? 'Video' : 'Downloading', 0, span))) return;
  if (aTrack && !(await ensureTrack(aBase, aTrack, 'Audio', 50, 50))) return;

  status('Saving…', 100);
  const vParts = await collect(vBase, vTrack);
  const vExt = vTrack.fmp4 ? 'mp4' : 'ts';
  saveBlob(new Blob(vParts, { type: vExt === 'mp4' ? 'video/mp4' : 'video/mp2t' }), NAME + (aTrack ? ' (video)' : '') + '.' + vExt);
  let msg = 'Done. Saved ' + NAME + '.' + vExt;
  if (aTrack) {
    const aParts = await collect(aBase, aTrack);
    const aExt = aTrack.fmp4 ? 'm4a' : /\.aac(\?|$)/i.test(aTrack.items[0].url) ? 'aac' : 'ts';
    saveBlob(new Blob(aParts), NAME + ' (audio).' + aExt);
    msg = 'Done. This stream keeps audio separate, so two files were saved: video and audio. In VLC: open the video, then Media > Open Multiple Files > Show More Options > Play another media synchronously and pick the audio file.';
  }
  status(msg, 100);
  await purge(vBase); if (aBase) await purge(aBase);
  $('pause').style.display = $('cancel').style.display = 'none';
  setTimeout(() => window.close(), aTrack ? 20000 : 4000);
}

async function fileMode() {
  status('Downloading file…');
  const r = await fetch(SRC, { credentials: 'include', signal: ctl.signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  saveBlob(await r.blob(), NAME + '.' + (q.get('ext') || 'mp4'));
  status('Done. Saved ' + NAME + '.' + (q.get('ext') || 'mp4'), 100);
  $('pause').style.display = $('cancel').style.display = 'none';
  setTimeout(() => window.close(), 4000);
}

$('pause').onclick = () => { STATE = 'paused'; ctl.abort(); status('Paused. Press Download Video on the same page again to resume where it stopped.'); $('pause').style.display = $('cancel').style.display = 'none'; };
$('cancel').onclick = async () => {
  STATE = 'cancelled'; ctl.abort(); status('Cancelled.'); $('pause').style.display = $('cancel').style.display = 'none';
  try { if (window.__bases) for (const b of window.__bases) await purge(b); } catch {}
  setTimeout(() => window.close(), 800);
};
(q.get('mode') === 'file' ? setReferer().then(fileMode) : main()).catch(e => { if (STATE === 'run') status('Failed: ' + e.message); });
