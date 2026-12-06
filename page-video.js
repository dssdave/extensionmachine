// ExtensionMachine: Video Grabber page hook (MAIN world, all frames, document_start)
(() => {
  if (window.__emv) return;
  const found = window.__emv = new Map();
  const RE = /\.(mp4|m4v|webm|mov|mkv|m3u8|ogv)(\?|#|$)/i;
  const CT = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl)/i;
  const add = (u, kind) => {
    try { u = new URL(String(u), location.href).href; } catch { return; }
    if (/^(blob|data):/.test(u)) return;
    if (!found.has(u)) found.set(u, { url: u, kind });
  };
  try {
    const of = window.fetch;
    window.fetch = function (...a) {
      try { const u = (a[0] && a[0].url) || a[0]; if (RE.test(String(u))) add(u, 'fetch'); } catch {}
      const p = of.apply(this, a);
      p.then(r => { try { if (CT.test(r.headers.get('content-type') || '')) add(r.url, 'fetch'); } catch {} }).catch(() => {});
      return p;
    };
    const xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      try {
        if (RE.test(String(u))) add(u, 'xhr');
        this.addEventListener('readystatechange', () => {
          try { if (this.readyState === 2 && CT.test(this.getResponseHeader('content-type') || '')) add(this.responseURL || u, 'xhr'); } catch {}
        });
      } catch {}
      return xo.apply(this, arguments);
    };
    // Force shadow roots open so obscured/encapsulated players are reachable
    const oa = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (i) { return oa.call(this, Object.assign({}, i, { mode: 'open' })); };
    // Players that assign src via property
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (d && d.set) Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true, get: d.get,
      set(v) { try { add(v, 'src'); } catch {} return d.set.call(this, v); }
    });
  } catch {}
})();
