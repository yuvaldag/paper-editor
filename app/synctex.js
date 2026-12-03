'use strict';
// SyncTeX: map a point in a compiled PDF to a source line, and a source line to a point in the PDF.
// Reads the <name>.synctex(.gz) file that LaTeX writes with -synctex=1 (tectonic: --synctex).
// No dependencies. Coordinates in and out are PDF points (1/72 in) from the top-left corner of a page.
const fs = require('fs');
const zlib = require('zlib');

const SP_PER_BP = 65781.76; // TeX scaled points per PDF point

const cache = new Map(); // file -> { mtime, data }
function load(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.data;
  let text = fs.readFileSync(file);
  if (file.endsWith('.gz')) text = zlib.gunzipSync(text);
  const data = parse(text.toString('utf8'));
  cache.set(file, { mtime: st.mtimeMs, data });
  return data;
}

// -> { inputs: {tag: path}, pages: Map<page, record[]> }
// record: { t: type char, tag, line, x, y, w, h, d, box: index of the innermost enclosing hbox or -1 }
function parse(text) {
  const inputs = {}, pages = new Map();
  let unit = 1, mag = 1000, xo = 0, yo = 0, page = 0, recs = null, stack = [];
  const num = /^([\[\(hvxkg$])(\d+),(-?\d+):(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/;
  let inContent = false;
  for (const line of text.split('\n')) {
    if (!inContent) {
      let m;
      if ((m = /^Input:(\d+):(.*)$/.exec(line))) inputs[m[1]] = m[2];
      else if ((m = /^Unit:(\d+)/.exec(line))) unit = +m[1];
      else if ((m = /^Magnification:(\d+)/.exec(line))) mag = +m[1] || 1000;
      else if ((m = /^X Offset:(-?\d+)/.exec(line))) xo = +m[1];
      else if ((m = /^Y Offset:(-?\d+)/.exec(line))) yo = +m[1];
      else if (line.startsWith('Content:')) inContent = true;
      continue;
    }
    // inputs can also be declared inside the content
    if (line.startsWith('Input:')) { const m = /^Input:(\d+):(.*)$/.exec(line); if (m) inputs[m[1]] = m[2]; continue; }
    const c = line[0];
    if (c === '{') { page = parseInt(line.slice(1), 10); recs = []; pages.set(page, recs); stack = []; continue; }
    if (c === '}') { recs = null; continue; }
    if (!recs) continue;
    if (c === ')' || c === ']') { stack.pop(); continue; }
    const m = num.exec(line);
    if (!m) continue;
    const k = (unit * mag) / 1000 / SP_PER_BP;
    const r = {
      t: c, tag: m[2], line: +m[3],
      x: (+m[4] + xo) * k, y: (+m[5] + yo) * k,
      w: m[6] != null ? +m[6] * k : 0, h: m[7] != null ? +m[7] * k : 0, d: m[8] != null ? +m[8] * k : 0,
      box: -1,
    };
    // the innermost horizontal box this record sits in
    for (let i = stack.length - 1; i >= 0; i--) if (recs[stack[i]].t === '(') { r.box = stack[i]; break; }
    recs.push(r);
    if (c === '(' || c === '[') stack.push(recs.length - 1);
  }
  return { inputs, pages };
}

// PDF point (page, x, y) -> { tag, line }. `ok(tag)` limits the answer to sources we can show.
function edit(data, page, x, y, ok) {
  const recs = data.pages.get(page);
  if (!recs || !recs.length) return null;
  const boxes = recs.map((r, i) => ({ r, i })).filter(({ r }) => r.t === '(' && r.w > 0);
  const inside = (r, pad = 1) => x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - r.h - pad && y <= r.y + r.d + pad;
  let cands = boxes.filter(({ r }) => inside(r));
  if (!cands.length) {
    // nearest line (vertically), preferring lines that span the clicked x
    // distance to the box's extent (top of the letters .. bottom of the descenders)
    const vd = (r) => (y < r.y - r.h ? r.y - r.h - y : y > r.y + r.d ? y - r.y - r.d : 0);
    const dist = ({ r }) => vd(r) + (x < r.x ? r.x - x : x > r.x + r.w ? x - r.x - r.w : 0) * 0.5 - (y < r.y ? 0.01 : 0);
    cands = boxes.slice().sort((a, b) => dist(a) - dist(b)).slice(0, 1);
  }
  cands.sort((a, b) => a.r.w - b.r.w); // innermost first
  const pick = (i) => {
    // records inside box i (directly or nested), nearest to the clicked x. Characters / math carry the line of
    // the text itself; glue and boxes at a paragraph's edges are tagged with the line that ended the paragraph.
    const within = recs.filter((r, j) => j !== i && ok(r.tag) && isIn(recs, r, i));
    let text = within.filter((r) => r.t === 'x' || r.t === '$');
    // the first record of a line repeats the line box's tag (the paragraph's end); prefer the others
    const B = recs[i], own = text.filter((r) => !(r.tag === B.tag && r.line === B.line));
    if (own.length) text = own;
    const list = text.length ? text : within;
    if (!list.length) return null;
    list.sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x));
    return { tag: list[0].tag, line: list[0].line, text: text.length > 0 };
  };
  // the innermost box that contains text (e.g. skip the empty indent box at a paragraph's start) …
  let fallback = null;
  for (const { r: B, i } of cands) {
    const hit = pick(i);
    if (hit && hit.text) return { tag: hit.tag, line: hit.line };
    if (!fallback) fallback = hit || (ok(B.tag) ? { tag: B.tag, line: B.line } : null);
  }
  // … or the line box that holds the clicked box
  for (const { i } of cands) {
    for (let b = recs[i].box; b !== -1; b = recs[b].box) {
      const hit = pick(b);
      if (hit && hit.text) return { tag: hit.tag, line: hit.line };
    }
  }
  if (fallback) return { tag: fallback.tag, line: fallback.line };
  // fall back to the nearest usable record on the page
  const any = recs.filter((r) => ok(r.tag));
  if (!any.length) return null;
  any.sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y));
  return { tag: any[0].tag, line: any[0].line };
}
function isIn(recs, r, boxIndex) {
  for (let b = r.box; b !== -1; b = recs[b].box) if (b === boxIndex) return true;
  return false;
}

// Source line -> first place it appears: { page, x, y } (y = top of the line). Tries nearby lines when the
// line itself produced no output (e.g. a blank line or a comment).
function view(data, tags, line) {
  const find = (ln) => {
    let best = null;
    for (const [page, recs] of data.pages)
      for (const r of recs) {
        if (r.line !== ln || !tags.has(r.tag) || r.t === '[') continue;
        const top = r.y - (r.h || 8);
        if (!best || page < best.page || (page === best.page && top < best.y)) best = { page, x: r.x, y: top };
      }
    return best;
  };
  for (let k = 0; k <= 40; k++) {
    const hit = find(line + k) || (k && find(line - k));
    if (hit) return hit;
  }
  return null;
}

module.exports = { load, parse, edit, view };
