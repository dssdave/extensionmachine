/**
 * ExtensionMachine — Background Service Worker
 * Handles: UTM Stripper, Referrer Blocker, Tab Limiter, WebRTC Blocker, UA Spoofer
 */

const UTM_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_reader', 'utm_referrer', 'fbclid', 'gclid', 'gclsrc',
  'dclid', 'msclkid', 'mc_eid', 'igshid', '_ga', 'ref', 'affiliate_id'
];

const REFERER_RULE_ID = 100;
const UA_RULE_ID      = 201;

const UA_PRESETS = {
  'chrome-win':     'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'chrome-mac':     'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'firefox-win':    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'safari-mac':     'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15',
  'mobile-ios':     'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1',
  'mobile-android': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
};

// ── Shared state ──────────────────────────────────────────────────────────────

let state = {
  utmStrip: false,
  refererBlock: false,
  tabLimitEnabled: false,
  tabLimit: 20,
  webrtc: false,
  uaSpoof: false,
  uaPreset: 'chrome-win'
};

chrome.storage.local.get([...Object.keys(state), 'adsOn', 'trackersOn'], (data) => {
  Object.assign(state, data);
  applyRefererBlocker(state.refererBlock);
  applyWebRTCBlock(state.webrtc);
  applyUASpoofer(state.uaSpoof, state.uaPreset);

  // Restore static rulesets — Chrome resets these to manifest defaults on every reload
  const enableIds = [];
  const disableIds = [];
  if (data.adsOn)      enableIds.push('ads');      else disableIds.push('ads');
  if (data.trackersOn) enableIds.push('trackers'); else disableIds.push('trackers');
  chrome.declarativeNetRequest.updateEnabledRulesets({
    enableRulesetIds: enableIds,
    disableRulesetIds: disableIds
  });
});

chrome.storage.onChanged.addListener((changes) => {
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key in state) state[key] = newValue;
  }
  if (changes.refererBlock) applyRefererBlocker(changes.refererBlock.newValue);
  if (changes.webrtc)       applyWebRTCBlock(changes.webrtc.newValue);
  if (changes.uaSpoof || changes.uaPreset) {
    applyUASpoofer(state.uaSpoof, state.uaPreset);
  }
});

// ── UTM Stripper ──────────────────────────────────────────────────────────────

chrome.webNavigation.onCommitted.addListener((details) => {
  if (!state.utmStrip) return;
  if (details.frameId !== 0) return;
  let url;
  try { url = new URL(details.url); } catch { return; }
  if (!url.search) return;
  const before = url.search;
  UTM_PARAMS.forEach(p => url.searchParams.delete(p));
  if (url.search !== before) chrome.tabs.update(details.tabId, { url: url.toString() });
});

// ── Referrer Blocker ──────────────────────────────────────────────────────────

async function applyRefererBlocker(enabled) {
  try {
    if (enabled) {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [REFERER_RULE_ID],
        addRules: [{
          id: REFERER_RULE_ID, priority: 1,
          action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'remove' }] },
          condition: { resourceTypes: ['main_frame', 'sub_frame'] }
        }]
      });
    } else {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [REFERER_RULE_ID] });
    }
  } catch (e) { console.warn('[EM] Referrer blocker:', e); }
}

// ── WebRTC IP Leak Blocker ────────────────────────────────────────────────────
// Uses Chrome's privacy API to prevent WebRTC from exposing your real IP.
// 'disable_non_proxied_udp' = most secure; only allows UDP through proxy.

function applyWebRTCBlock(enabled) {
  try {
    if (enabled) {
      chrome.privacy.network.webRTCIPHandlingPolicy.set({ value: 'disable_non_proxied_udp' });
    } else {
      chrome.privacy.network.webRTCIPHandlingPolicy.clear({});
    }
  } catch (e) { console.warn('[EM] WebRTC blocker:', e); }
}

// ── User-Agent Spoofer ────────────────────────────────────────────────────────
// Injects a dynamic declarativeNetRequest rule to override the User-Agent header.

async function applyUASpoofer(enabled, presetKey) {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [UA_RULE_ID] });
    if (enabled && UA_PRESETS[presetKey]) {
      await chrome.declarativeNetRequest.updateDynamicRules({
        addRules: [{
          id: UA_RULE_ID, priority: 2,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'User-Agent', operation: 'set', value: UA_PRESETS[presetKey] }]
          },
          condition: {
            resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'script', 'image', 'stylesheet', 'other']
          }
        }]
      });
    }
  } catch (e) { console.warn('[EM] UA Spoofer:', e); }
}

// ── Tab Limiter ───────────────────────────────────────────────────────────────

chrome.tabs.onCreated.addListener(async () => {
  if (!state.tabLimitEnabled) return;
  const tabs = await chrome.tabs.query({});
  const limit = state.tabLimit || 20;
  if (tabs.length > limit) {
    chrome.notifications.create('em-tab-limit-' + Date.now(), {
      type: 'basic', iconUrl: 'icons/icon48.png',
      title: 'ExtensionMachine: Tab Limit',
      message: `${tabs.length} tabs open — your limit is ${limit}.`
    });
  }
});

// ── Video Grabber ─────────────────────────────────────────────────────────────

const netMap = {};   // tabId -> { url: {size, ct} }
const VID_RE = /\.(mp4|m4v|webm|mov|mkv|m3u8|ogv)(\?|#|$)/i;
const SEG_RE = /\.(ts|m4s|aac|vtt|srt)(\?|#|$)/i;
const VCT_RE = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl)/i;

async function loadNet(tabId) {
  if (!netMap[tabId]) {
    const k = 'net' + tabId;
    const s = await chrome.storage.session.get(k);
    netMap[tabId] = s[k] || {};
  }
  return netMap[tabId];
}

chrome.webRequest.onResponseStarted.addListener((d) => {
  if (d.tabId < 0) return;
  const h = {};
  (d.responseHeaders || []).forEach(x => { h[x.name.toLowerCase()] = x.value || ''; });
  const ct = (h['content-type'] || '').split(';')[0].trim();
  if (SEG_RE.test(d.url) || /^video\/(mp2t|iso\.segment)$/i.test(ct)) return;
  if (!(VCT_RE.test(ct) || VID_RE.test(d.url) || (d.type === 'media'))) return;
  if (/^(text|image)\//i.test(ct)) return;
  let size = +h['content-length'] || 0;
  const cr = /\/(\d+)$/.exec(h['content-range'] || '');
  if (cr) size = +cr[1];
  loadNet(d.tabId).then(m => {
    m[d.url] = { size: size || (m[d.url] && m[d.url].size) || 0, ct };
    chrome.storage.session.set({ ['net' + d.tabId]: m });
  });
}, { urls: ['<all_urls>'] }, ['responseHeaders']);

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || d.transitionType === 'reload') return;
  delete netMap[d.tabId];
  chrome.storage.session.remove('net' + d.tabId);
});
chrome.tabs.onRemoved.addListener((id) => { delete netMap[id]; chrome.storage.session.remove('net' + id); });

function pageScan() {
  const out = [], seen = new Set();
  const RE = /\.(mp4|m4v|webm|mov|mkv|m3u8|ogv)(\?|#|$)/i;
  const push = (u, kind, extra) => {
    try { u = new URL(u, location.href).href; } catch { return; }
    if (/^(data|blob):/.test(u) || seen.has(u)) return;
    seen.add(u); out.push(Object.assign({ url: u, kind }, extra || {}));
  };
  if (window.__emv) [...window.__emv.values()].forEach(x => push(x.url, x.kind));
  const vids = [];
  const walk = (root) => root.querySelectorAll('*').forEach(el => {
    if (el.tagName === 'VIDEO') vids.push(el);
    if (el.shadowRoot) walk(el.shadowRoot);
  });
  walk(document);
  vids.forEach(v => {
    const meta = { w: v.videoWidth, h: v.videoHeight, dur: isFinite(v.duration) ? Math.round(v.duration) : 0 };
    [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(s => s.src)].filter(Boolean).forEach(u => push(u, 'video', meta));
  });
  performance.getEntriesByType('resource').forEach(e => { if (RE.test(e.name) || e.initiatorType === 'video') push(e.name, 'perf'); });
  document.querySelectorAll('meta[property^="og:video"],meta[name="twitter:player:stream"],link[rel="preload"][as="video"]').forEach(m => {
    const u = m.content || m.href; if (u && RE.test(u)) push(u, 'meta');
  });
  try {
    const html = document.documentElement.innerHTML.replace(/\\\//g, '/').replace(/&amp;/g, '&');
    const re = /https?:\/\/[^\s"'<>\\)]+?\.(?:mp4|m4v|webm|mov|m3u8)(?:\?[^\s"'<>\\)]*)?/gi;
    let m, n = 0; while ((m = re.exec(html)) && n++ < 50) push(m[0], 'html');
  } catch {}
  return { frame: location.href, items: out, vids: vids.length };
}


async function runInFrames(tabId, func, ms = 3000) {
  let fr = [];
  try { fr = await chrome.webNavigation.getAllFrames({ tabId }) || []; } catch {}
  if (!fr.length) fr = [{ frameId: 0 }];
  const res = await Promise.all(fr.map(f => Promise.race([
    chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, world: 'MAIN', func }).then(r => r[0]).catch(() => null),
    new Promise(r => setTimeout(() => r(null), ms))
  ])));
  return res.filter(Boolean);
}

async function probeSize(u) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 3500);
    const r = await fetch(u, { headers: { Range: 'bytes=0-0' }, signal: ctl.signal });
    clearTimeout(t);
    const cr = /\/(\d+)$/.exec(r.headers.get('content-range') || '');
    const size = cr ? +cr[1] : +r.headers.get('content-length') || 0;
    const ct = (r.headers.get('content-type') || '').split(';')[0];
    r.body && r.body.cancel();
    return { size, ct, ok: r.ok };
  } catch { return { size: 0, ct: '', ok: false }; }
}

async function scanTab(tabId) {
  const net = await loadNet(tabId);
  const cands = {};
  const add = (url, kind, extra) => {
    if (SEG_RE.test(url)) return;
    cands[url] = Object.assign(cands[url] || { url }, extra || {}, { kind });
  };
  Object.entries(net).forEach(([u, v]) => add(u, null, { size: v.size, ct: v.ct }));
  let vids = 0;
  const frames = await runInFrames(tabId, pageScan);
  frames.forEach(f => {
    const r = f.result; if (!r) return;
    vids += r.vids;
    r.items.forEach(i => add(i.url, null, { w: i.w, h: i.h, dur: i.dur }));
  });
  const list = Object.values(cands);
  list.forEach(c => { c.kind = /\.m3u8(\?|#|$)/i.test(c.url) || /mpegurl/i.test(c.ct || '') ? 'hls' : 'file'; });
  await Promise.all(list.filter(c => c.kind === 'file' && !c.size).map(async c => {
    const p = await probeSize(c.url); c.size = p.size; c.ct = c.ct || p.ct; c.bad = !p.ok && !p.size;
  }));
  // drop HLS playlists that are not video (thumbnails, subtitles), read duration
  await Promise.all(list.filter(c => c.kind === 'hls').map(async c => {
    try {
      const ctl = new AbortController(); setTimeout(() => ctl.abort(), 5000);
      const t = await (await fetch(c.url, { signal: ctl.signal })).text();
      const first = t.split('\n').map(x => x.trim()).find(x => x && x[0] !== '#') || '';
      if (/\.(jpe?g|png|webp|gif|vtt|srt|aac|mp3|m4a)(\?|#|$)/i.test(first)) c.bad = true;
      c.dur = Math.round([...t.matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + +m[1], 0)) || c.dur;
      if (/#EXT-X-STREAM-INF/.test(t)) {
        const ls = t.split('\n').map(x => x.trim()), vs = [];
        ls.forEach((l, i) => { if (l.startsWith('#EXT-X-STREAM-INF')) {
          const bw = +(/BANDWIDTH=(\d+)/.exec(l) || [0, 0])[1], res = (/RESOLUTION=(\d+x\d+)/.exec(l) || [])[1] || '';
          const nx = ls.slice(i + 1).find(x => x && x[0] !== '#');
          if (nx && !vs.some(v => v.bw === bw)) vs.push({ bw, res, h: +(res.split('x')[1] || 0), url: new URL(nx, c.url).href });
        } });
        vs.sort((a, b) => b.bw - a.bw); c.variants = vs.map(v => ({ bw: v.bw, res: v.res, h: v.h }));
        if (vs[0]) { const ctl2 = new AbortController(); setTimeout(() => ctl2.abort(), 5000);
          const t2 = await (await fetch(vs[0].url, { signal: ctl2.signal })).text();
          c.dur = Math.round([...t2.matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + +m[1], 0)) || c.dur; }
        c.sepAudio = /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/.test(t);
      }
      if (/#EXT-X-KEY:.*METHOD=(?!NONE|AES-128)/.test(t)) c.drm = true;
    } catch {}
  }));
  let out = list.filter(c => !c.bad && !c.drm && !(c.kind === 'file' && c.size && c.size < 150000) && !/(^image|text|audio\/(?!mpegurl))/.test(c.ct || ''));
  // one HLS entry per directory, prefer master playlists
  const hls = out.filter(c => c.kind === 'hls');
  if (hls.length > 1) {
    const byDir = {};
    hls.forEach(c => { const d = c.url.replace(/[^/]*$/, ''); const cur = byDir[d];
      if (!cur || (/master/i.test(c.url) && !/master/i.test(cur.url))) byDir[d] = c; });
    const keep = new Set(Object.values(byDir));
    out = out.filter(c => c.kind !== 'hls' || keep.has(c));
  }
  out.sort((a, b) => (b.size || 0) - (a.size || 0) || (a.kind === 'hls' ? -1 : 1));
  return { cands: out, vids };
}

const safeName = (t) => (t || 'video').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'video';

async function downloadCand(c, tab, bw) {
  const name = safeName(tab.title);
  const ref = tab.url || '';
  const viaTab = (extra) => chrome.tabs.create({
    url: chrome.runtime.getURL('downloader.html') + '?u=' + encodeURIComponent(c.url) + '&ref=' + encodeURIComponent(ref) + '&name=' + encodeURIComponent(name) + extra,
    active: true
  });
  if (c.kind === 'hls') return viaTab(bw ? '&bw=' + bw : '');
  let ext = (/\.(mp4|m4v|webm|mov|mkv|ogv)(\?|#|$)/i.exec(new URL(c.url).pathname + '#') || [])[1] || (/webm/.test(c.ct || '') ? 'webm' : 'mp4');
  try {
    const id = await chrome.downloads.download({ url: c.url, filename: name + '.' + ext, conflictAction: 'uniquify' });
    chrome.downloads.onChanged.addListener(function f(ch) {
      if (ch.id !== id || !ch.state) return;
      if (ch.state.current === 'interrupted') { chrome.downloads.onChanged.removeListener(f); viaTab('&mode=file&ext=' + ext); }
      else if (ch.state.current === 'complete') chrome.downloads.onChanged.removeListener(f);
    });
  } catch (e) { viaTab('&mode=file&ext=' + ext); }
}

function recordInPage() {
  const vids = [];
  const walk = (root) => root.querySelectorAll('*').forEach(el => { if (el.tagName === 'VIDEO') vids.push(el); if (el.shadowRoot) walk(el.shadowRoot); });
  walk(document);
  const v = vids.filter(x => x.readyState > 0).sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)[0];
  if (!v) return false;
  const stream = (v.captureStream || v.mozCaptureStream).call(v);
  const rec = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus') ? 'video/webm;codecs=vp9,opus' : 'video/webm' });
  const chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const btn = document.createElement('button');
  btn.textContent = '● Recording… click to stop & save';
  btn.style.cssText = 'position:fixed;z-index:2147483647;top:10px;right:10px;padding:10px 14px;background:#d00;color:#fff;border:0;border-radius:6px;font:14px system-ui;cursor:pointer';
  document.documentElement.appendChild(btn);
  let stopped = false;
  const stop = () => { if (!stopped) { stopped = true; try { rec.stop(); } catch {} } };
  rec.onstop = () => {
    btn.remove();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
    a.download = (document.title || 'video').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 100) + '.webm';
    document.documentElement.appendChild(a); a.click(); a.remove();
  };
  btn.onclick = stop; v.addEventListener('ended', stop, { once: true });
  v.muted = false; v.currentTime = 0; v.play().catch(() => {});
  rec.start(1000);
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || !msg.em) return;
  (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (msg.em === 'scan') respond(await scanTab(tab.id));
    else if (msg.em === 'download') { await downloadCand(msg.cand, tab, msg.bw); respond({ ok: true }); }
    else if (msg.em === 'record') {
      const r = await runInFrames(tab.id, recordInPage);
      respond({ ok: r.some(x => x.result) });
    }
  })().catch(e => respond({ error: String(e) }));
  return true;
});
