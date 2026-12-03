// PDF viewer built on pdf.js, so the app can tell where in the PDF the user double-clicks (SyncTeX).
// Pages are drawn on canvases, lazily, at the pane's width; reloading keeps the scroll position.
import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const GAP = 12; // px between pages

class PdfView {
  constructor(host, { onDblClick } = {}) {
    this.host = host;
    this.onDblClick = onDblClick;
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
    this.host.scrollTo({ top: Math.max(0, top - this.host.clientHeight / 3), behavior: 'smooth' });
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
    for (const p of this.pages) if (p.task) p.task.cancel();
    if (this.doc) this.doc.destroy();
    this.doc = null;
    this.pages = [];
    this.inner.innerHTML = '';
  }
}

window.PdfView = { create: (host, opts) => new PdfView(host, opts) };
window.dispatchEvent(new Event('pdfview-ready'));
