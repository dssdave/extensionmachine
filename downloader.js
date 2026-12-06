// HLS (.m3u8) downloader: fetches all segments, decrypts AES-128, saves one file.
const q = new URLSearchParams(location.search);
const SRC = q.get('u'), REF = q.get('ref') || '', NAME = q.get('name') || 'video';
let CANCELLED = false; const ctl = new AbortController();
const $ = id => document.getElementById(id);
const status = (t, p) => { $('t').textContent = t; if (p != null) $('fill').style.width = p + '%'; };

async function setReferer() {
  try {
    const tab = await chrome.tabs.getCurrent();
    const hdrs = [];
    if (REF) {
      hdrs.push({ header: 'referer', operation: 'set', value: REF });
      hdrs.push({ header: 'origin', operation: 'set', value: new URL(REF).origin });
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [9001],
      addRules: [{ id: 9001, priority: 1, action: { type: 'modifyHeaders', requestHeaders: hdrs },
        condition: { tabIds: [tab.id], resourceTypes: ['xmlhttprequest'] } }]
    });
  } catch (e) {}
}
const get = async (u, buf) => {
  const r = await fetch(u, { credentials: 'include', signal: ctl.signal });
  if (!r.ok) throw new Error(r.status + ' ' + u);
  return buf ? r.arrayBuffer() : r.text();
};
const abs = (u, base) => new URL(u, base).href;

async function resolvePlaylist(url) {
  let txt = await get(url);
  if (/#EXT-X-STREAM-INF/.test(txt)) {
    const lines = txt.split('\n').map(s => s.trim());
    let best = null, bw = -1;
    lines.forEach((l, i) => {
      if (l.startsWith('#EXT-X-STREAM-INF')) {
        const b = +(/BANDWIDTH=(\d+)/.exec(l) || [0, 0])[1];
        const next = lines.slice(i + 1).find(x => x && !x.startsWith('#'));
        if (next && b > bw) { bw = b; best = next; }
      }
    });
    url = abs(best, url); txt = await get(url);
  }
  return { url, txt };
}

async function fileMode() {
  status('Downloading file…');
  const r = await fetch(SRC, { credentials: 'include', signal: ctl.signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = NAME + '.' + (q.get('ext') || 'mp4');
  document.body.appendChild(a); a.click();
  status('Done. Saved ' + a.download, 100);
  $('cancel').style.display = 'none'; setTimeout(() => window.close(), 4000);
}
async function main() {
  await setReferer();
  if (q.get('mode') === 'file') return fileMode();
  status('Reading playlist…');
  const { url, txt } = await resolvePlaylist(SRC);
  const lines = txt.split('\n').map(s => s.trim()).filter(Boolean);
  let key = null, iv = null, mapUrl = null, seq = 0, segs = [];
  const ms = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(txt); if (ms) seq = +ms[1];
  for (const l of lines) {
    if (l.startsWith('#EXT-X-KEY')) {
      if (/METHOD=AES-128/.test(l)) {
        key = { uri: abs(/URI="([^"]+)"/.exec(l)[1], url), iv: (/IV=0x([0-9a-f]+)/i.exec(l) || [])[1] || null };
      } else if (/METHOD=NONE/.test(l)) key = null;
      else if (/METHOD=/.test(l)) throw new Error('This stream uses DRM encryption and cannot be downloaded.');
    } else if (l.startsWith('#EXT-X-MAP')) mapUrl = abs(/URI="([^"]+)"/.exec(l)[1], url);
    else if (!l.startsWith('#')) segs.push({ url: abs(l, url), key, seq: seq++ });
  }
  if (q.get('limit')) segs = segs.slice(0, +q.get('limit'));
  if (!segs.length) throw new Error('No segments found.');
  const keyCache = {};
  const getKey = async k => keyCache[k.uri] || (keyCache[k.uri] = crypto.subtle.importKey('raw', await get(k.uri, true), 'AES-CBC', false, ['decrypt']));
  const parts = new Array(segs.length + (mapUrl ? 1 : 0));
  let done = 0, idx = 0; const total = parts.length;
  const fetchOne = async (i, u, k, sq) => {
    let buf = await get(u, true);
    if (k) {
      const ivb = new Uint8Array(16);
      if (k.iv) { const h = k.iv.padStart(32, '0'); for (let j = 0; j < 16; j++) ivb[j] = parseInt(h.substr(j * 2, 2), 16); }
      else new DataView(ivb.buffer).setUint32(12, sq);
      buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivb }, await getKey(k), buf);
    }
    parts[i] = new Blob([buf]); done++; status(`Downloading ${done}/${total}`, done / total * 100);
  };
  const jobs = [];
  if (mapUrl) jobs.push(() => fetchOne(0, mapUrl, null, 0));
  segs.forEach((s, i) => jobs.push(() => fetchOne(i + (mapUrl ? 1 : 0), s.url, s.key, s.seq)));
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (idx < jobs.length && !CANCELLED) { const j = jobs[idx++]; for (let t = 0; ; t++) { try { await j(); break; } catch (e) { if (t >= 3 || CANCELLED) throw e; } } }
  }));
  if (CANCELLED) return;
  const ext = mapUrl || /\.(m4s|mp4)(\?|$)/i.test(segs[0].url) ? 'mp4' : 'ts';
  const outParts = parts;
  const blob = new Blob(outParts, { type: ext === 'mp4' ? 'video/mp4' : 'video/mp2t' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = NAME + '.' + ext;
  document.body.appendChild(a); a.click();
  status('Done. Saved ' + a.download, 100);
  $('cancel').style.display = 'none'; setTimeout(() => window.close(), 4000);
}
$('cancel').onclick = () => { CANCELLED = true; ctl.abort(); status('Cancelled.'); $('cancel').style.display = 'none'; setTimeout(() => window.close(), 800); };
main().catch(e => { if (!CANCELLED) status('Failed: ' + e.message); $('cancel').style.display = 'none'; });
