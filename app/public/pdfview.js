// PDF viewer built on pdf.js, so the app can tell where in the PDF the user double-clicks (SyncTeX).
// Pages are drawn on canvases, lazily, at the pane's width; reloading keeps the scroll position.
import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const GAP = 12; // px between pages
// Smooth scrolling is not animated in a background page; jump instead, so the PDF is in place when shown.
const scrollBehavior = () => (document.hidden ? 'auto' : 'smooth');

// Search normalization: Unicode-compatible forms (ligatures like "ﬁ" -> "fi", math italic letters -> plain),
// lower case, and any run of whitespace -> one space. `map[k]` is the index in the original text of the
// k-th normalized character, so matches can be placed back on the page.
function normalize(text, withMap = false) {
  let s = '';
  const map = [];
  let space = true;
  for (let i = 0; i < text.length; i++) {
    for (const c of text[i].normalize('NFKC').toLowerCase()) {
      if (/\s/.test(c)) {
        if (space) continue;
        s += ' ';
        space = true;
      } else {
        s += c;
        space = false;
      }
      if (withMap) map.push(i);
    }
  }
  if (s.endsWith(' ')) { s = s.slice(0, -1); map.pop(); }
  return withMap ? { s, map } : s;
}

class PdfView {
  constructor(host, { onDblClick, onSearch, onLink } = {}) {
    this.host = host;
    this.onDblClick = onDblClick;
    this.onLink = onLink; // called after following an internal link: (page, x, y) of its target
    this.onSearch = onSearch; // called when the matches change by themselves (the PDF was reloaded)
    this.query = '';
    this.hits = []; // { p, rects: [{x, y, w, h} as fractions of the page] }
    this.cur = -1;
    this.searchId = 0;
    this.zoom = 1;
    this.doc = null;
    this.pages = []; // { num, page, w, h, el, canvas, scale, task }
    this.loadId = 0;
    host.classList.add('pv');
    this.inner = document.createElement('div');
    this.inner.className = 'pv-inner';
    host.appendChild(this.inner);
    let raf = 0;
    host.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; this.renderVisible(); }); }, { passive: true });
    let rt = 0, lastW = host.clientWidth;
    new ResizeObserver(() => {
      if (Math.abs(host.clientWidth - lastW) < 2) return;
      lastW = host.clientWidth;
      clearTimeout(rt);
      rt = setTimeout(() => this.relayout(), 120);
    }).observe(host);
    this.bindDblClick(this.inner);
  }

  get loaded() { return !!this.doc; }

  // Width-fitting scale (times the zoom factor) for a page of width w (PDF points).
  scaleFor(w) {
    const avail = Math.max(200, this.host.clientWidth - 2 * GAP);
    return (avail / w) * this.zoom;
  }

  // Where the reader is: page index + fraction into it, at the top of the pane.
  anchor() {
    if (!this.pages.length) return null;
    const top = this.host.scrollTop + 1;
    for (let i = 0; i < this.pages.length; i++) {
      const el = this.pages[i].el;
      if (el.offsetTop + el.offsetHeight + GAP > top) return { i, f: Math.max(0, (top - el.offsetTop) / el.offsetHeight) };
    }
    return { i: this.pages.length - 1, f: 0 };
  }
  restore(a) {
    if (!a || !this.pages.length) return;
    const p = this.pages[Math.min(a.i, this.pages.length - 1)];
    this.host.scrollTop = p.el.offsetTop + a.f * p.el.offsetHeight - 1;
  }

  async load(url) {
    const id = ++this.loadId;
    const keep = this.anchor();
    let doc;
    try {
      doc = await pdfjsLib.getDocument({ url, isEvalSupported: false }).promise;
    } catch (e) {
      if (id === this.loadId) throw e;
      return;
    }
    if (id !== this.loadId) { doc.destroy(); return; }
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      pages.push({ num: n, page, w: vp.width, h: vp.height });
    }
    if (id !== this.loadId) { doc.destroy(); return; }
    // Build the new pages off-screen, draw the ones that will be visible, then swap: no flash of empty pages.
    const inner = document.createElement('div');
    inner.className = 'pv-inner';
    pages.forEach((p, i) => this.makePage(p, i, inner));
    const old = { doc: this.doc, pages: this.pages, inner: this.inner };
    this.pages = pages;
    this.host.replaceChild(inner, this.inner);
    this.inner = inner;
    this.bindDblClick(inner);
    this.restore(keep);
    await Promise.all(this.visible().map((p) => this.draw(p)));
    for (const p of old.pages) if (p.task) p.task.cancel();
    if (old.doc) old.doc.destroy();
    this.doc = doc;
    this.renderVisible();
    for (const p of pages) this.addLinks(p, doc, id);
    // Keep an open search alive across recompiles, staying near the match the reader was on.
    if (this.query) {
      const n = await this.search(this.query, { keep: true });
      if (n != null && this.onSearch) this.onSearch();
    }
  }
  bindDblClick(inner) {
    inner.addEventListener('dblclick', (e) => {
      const el = e.target.closest('.pv-page');
      if (!el || !this.onDblClick) return;
      const p = this.pages[+el.dataset.i];
      const r = el.getBoundingClientRect();
      e.preventDefault();
      this.onDblClick(p.num, (e.clientX - r.left) / p.scale, (e.clientY - r.top) / p.scale);
    });
  }
  // Clickable links: hyperref's internal links (\ref, \cite, the table of contents…) scroll to their target,
  // web links open in a new tab. Placed in % of the page, so zooming needs no update.
  async addLinks(p, doc, id) {
    let annots;
    try { annots = await p.page.getAnnotations({ intent: 'display' }); } catch { return; }
    if (id !== this.loadId) return;
    for (const a of annots) {
      if (a.subtype !== 'Link' || !a.rect || (!a.url && !a.dest && !a.unsafeUrl)) continue;
      const [x1, y1, x2, y2] = a.rect;
      const el = document.createElement('a');
      el.className = 'pv-link';
      el.style.left = `${(Math.min(x1, x2) / p.w) * 100}%`;
      el.style.top = `${((p.h - Math.max(y1, y2)) / p.h) * 100}%`;
      el.style.width = `${(Math.abs(x2 - x1) / p.w) * 100}%`;
      el.style.height = `${(Math.abs(y2 - y1) / p.h) * 100}%`;
      const url = a.url || a.unsafeUrl;
      if (url) {
        el.href = url;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        el.title = url;
      } else {
        el.href = '#';
        el.title = 'Go to the target of this link';
        el.addEventListener('click', (e) => { e.preventDefault(); this.goToDest(doc, a.dest); });
      }
      el.addEventListener('dblclick', (e) => e.stopPropagation());
      p.el.appendChild(el);
    }
  }
  async goToDest(doc, dest) {
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(d)) return;
      const idx = typeof d[0] === 'number' ? d[0] : await doc.getPageIndex(d[0]);
      const p = this.pages[idx];
      if (!p) return;
      // [page, {name: 'XYZ'}, left, top, zoom] | FitH [page, name, top] | FitR [page, name, l, b, r, t] | Fit
      const kind = d[1] && d[1].name;
      const top = kind === 'XYZ' ? d[3] : kind === 'FitH' || kind === 'FitBH' ? d[2] : kind === 'FitR' ? d[5] : null;
      const left = kind === 'XYZ' || kind === 'FitR' ? d[2] : null;
      const y = top == null ? 0 : Math.max(0, p.h - top);
      this.show(idx + 1, y, left);
      if (this.onLink) this.onLink(idx + 1, left == null ? 72 : left + 2, y + 6);
    } catch {}
  }
  makePage(p, i, inner) {
    p.scale = this.scaleFor(p.w);
    p.el = document.createElement('div');
    p.el.className = 'pv-page';
    p.el.dataset.i = i;
    p.el.style.width = `${Math.round(p.w * p.scale)}px`;
    p.el.style.height = `${Math.round(p.h * p.scale)}px`;
    p.canvas = document.createElement('canvas');
    p.el.appendChild(p.canvas);
    p.drawn = 0;
    inner.appendChild(p.el);
  }
  visible() {
    const top = this.host.scrollTop - this.host.clientHeight * 0.5, bottom = this.host.scrollTop + this.host.clientHeight * 1.5;
    return this.pages.filter((p) => p.el.offsetTop + p.el.offsetHeight > top && p.el.offsetTop < bottom);
  }
  renderVisible() { for (const p of this.visible()) this.draw(p); }
  async draw(p) {
    if (p.drawn === p.scale) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    const dpr = window.devicePixelRatio || 1;
    const vp = p.page.getViewport({ scale: p.scale * dpr });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    const scale = p.scale;
    p.task = p.page.render({ canvasContext: c.getContext('2d'), viewport: vp });
    try { await p.task.promise; } catch { return; }
    p.task = null;
    if (p.scale !== scale) return;
    c.style.width = '100%';
    c.style.height = '100%';
    p.el.replaceChild(c, p.canvas);
    p.canvas = c;
    p.drawn = scale;
  }
  relayout() {
    if (!this.pages.length) return;
    const keep = this.anchor();
    for (const p of this.pages) {
      p.scale = this.scaleFor(p.w);
      p.el.style.width = `${Math.round(p.w * p.scale)}px`;
      p.el.style.height = `${Math.round(p.h * p.scale)}px`;
    }
    this.restore(keep);
    this.renderVisible();
  }
  setZoom(z) {
    this.zoom = Math.max(0.4, Math.min(4, z));
    this.relayout();
    return this.zoom;
  }
  // Scroll to a point (PDF points from the page's top-left) and flash a marker there.
  show(pageNum, y, x = null) {
    const p = this.pages[pageNum - 1];
    if (!p) return false;
    const top = p.el.offsetTop + y * p.scale;
    this.host.scrollTo({ top: Math.max(0, top - this.host.clientHeight / 3), behavior: scrollBehavior() });
    const m = document.createElement('div');
    m.className = 'pv-mark';
    m.style.top = `${Math.max(0, y * p.scale - 4)}px`;
    m.style.height = `${Math.max(14, 14 * p.scale)}px`;
    if (x != null) { const a = document.createElement('span'); a.className = 'pv-arrow'; a.style.left = `${Math.max(0, x * p.scale - 22)}px`; m.appendChild(a); }
    p.el.appendChild(m);
    setTimeout(() => m.remove(), 2200);
    setTimeout(() => this.renderVisible(), 400);
    return true;
  }
  clear() {
    this.loadId++;
    this.searchId++;
    this.hits = [];
    this.cur = -1;
    for (const p of this.pages) if (p.task) p.task.cancel();
    if (this.doc) this.doc.destroy();
    this.doc = null;
    this.pages = [];
    this.inner.innerHTML = '';
  }

  // ---------- search ----------
  // The text of a page with the box of each text run, from pdf.js's text content (cached per page).
  pageText(p) {
    if (!p.textP) {
      p.textP = (async () => {
        const vp = p.page.getViewport({ scale: 1 });
        const tc = await p.page.getTextContent();
        let text = '';
        const runs = [];
        for (const it of tc.items) {
          if (typeof it.str !== 'string') continue;
          if (it.str) {
            const t = pdfjsLib.Util.transform(vp.transform, it.transform);
            const h = Math.hypot(t[2], t[3]) || it.height || 1;
            runs.push({ start: text.length, end: text.length + it.str.length, x: t[4], y: t[5] - h, w: it.width, h });
            text += it.str;
          }
          if (it.hasEOL && text && !text.endsWith(' ')) text += ' ';
        }
        return { ...normalize(text, true), runs, W: vp.width, H: vp.height };
      })();
    }
    return p.textP;
  }
  // Boxes (as fractions of the page) covering original characters [a, b) of a page.
  rectsFor(T, a, b) {
    const out = [];
    for (const r of T.runs) {
      if (r.end <= a || r.start >= b) continue;
      const len = r.end - r.start;
      const x0 = r.x + (r.w * (Math.max(a, r.start) - r.start)) / len;
      const x1 = r.x + (r.w * (Math.min(b, r.end) - r.start)) / len;
      out.push({ x: x0 / T.W, y: (r.y - r.h * 0.1) / T.H, w: Math.max(1, x1 - x0) / T.W, h: (r.h * 1.25) / T.H });
    }
    return out;
  }
  // Find every match of `query` (case-insensitive, any whitespace matches any whitespace). Returns the number
  // of matches, or null if a newer search started meanwhile. keep: stay near the current match (after a reload).
  async search(query, { keep = false } = {}) {
    const id = ++this.searchId;
    const q = normalize(query || '');
    const old = keep && this.cur >= 0 ? this.hits[this.cur] : null;
    const oldAt = old ? { page: old.p.num, y: old.rects[0] ? old.rects[0].y : 0 } : null;
    this.query = q;
    this.removeHits();
    this.hits = [];
    this.cur = -1;
    if (!q) return 0;
    const hits = [];
    for (const p of this.pages) {
      const T = await this.pageText(p);
      if (id !== this.searchId) return null;
      for (let i = T.s.indexOf(q); i !== -1; i = T.s.indexOf(q, i + 1)) {
        hits.push({ p, rects: this.rectsFor(T, T.map[i], T.map[i + q.length - 1] + 1) });
      }
    }
    this.hits = hits;
    if (hits.length) {
      // Start from the match the reader was on, else the first match at or below the top of the view.
      const at = (h) => h.p.el.offsetTop + (h.rects[0] ? h.rects[0].y : 0) * h.p.el.offsetHeight;
      let k = oldAt ? hits.findIndex((h) => h.p.num > oldAt.page || (h.p.num === oldAt.page && (h.rects[0] ? h.rects[0].y : 0) >= oldAt.y - 1e-4)) : hits.findIndex((h) => at(h) >= this.host.scrollTop);
      this.cur = k < 0 ? 0 : k;
    }
    this.drawHits();
    if (this.cur >= 0 && !keep) this.focusHit();
    return hits.length;
  }
  removeHits() { for (const el of this.inner.querySelectorAll('.pv-hit')) el.remove(); }
  drawHits() {
    this.removeHits();
    this.hits.forEach((h, k) => {
      h.els = h.rects.map((r) => {
        const d = document.createElement('div');
        d.className = k === this.cur ? 'pv-hit cur' : 'pv-hit';
        d.style.left = `${r.x * 100}%`;
        d.style.top = `${r.y * 100}%`;
        d.style.width = `${r.w * 100}%`;
        d.style.height = `${r.h * 100}%`;
        h.p.el.appendChild(d);
        return d;
      });
    });
  }
  focusHit() {
    const h = this.hits[this.cur];
    if (!h || !h.rects.length) return;
    const r = h.rects[0], el = h.p.el;
    this.host.scrollTo({
      top: Math.max(0, el.offsetTop + r.y * el.offsetHeight - this.host.clientHeight / 3),
      left: Math.max(0, el.offsetLeft + r.x * el.offsetWidth - this.host.clientWidth / 3),
      behavior: scrollBehavior(),
    });
    setTimeout(() => this.renderVisible(), 400);
  }
  // Go to the next (dir = 1) or previous (dir = -1) match.
  step(dir) {
    if (!this.hits.length) return;
    const was = this.hits[this.cur];
    if (was) for (const d of was.els || []) d.classList.remove('cur');
    this.cur = (this.cur + dir + this.hits.length) % this.hits.length;
    for (const d of this.hits[this.cur].els || []) d.classList.add('cur');
    this.focusHit();
  }
  clearSearch() {
    this.searchId++;
    this.query = '';
    this.hits = [];
    this.cur = -1;
    this.removeHits();
  }
}

window.PdfView = { create: (host, opts) => new PdfView(host, opts) };
window.dispatchEvent(new Event('pdfview-ready'));
