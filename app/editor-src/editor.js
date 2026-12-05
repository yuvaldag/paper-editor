// Live-preview editor for markdown and LaTeX (CodeMirror 6 + KaTeX).
// Build with ./build.sh -> app/public/vendor/editor.bundle.js (exposes window.MDEditor).
import { EditorState, StateField, StateEffect, Compartment, Prec, Annotation } from '@codemirror/state';
import { EditorView, Decoration, WidgetType, keymap, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { search, searchKeymap, openSearchPanel, closeSearchPanel, searchPanelOpen, highlightSelectionMatches } from '@codemirror/search';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree, ensureSyntaxTree, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import katex from 'katex';

// Display-math environments recognised in both markdown and LaTeX files.
const MATH_ENVS = new Set([
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'alignat', 'alignat*', 'flalign', 'flalign*', 'eqnarray', 'eqnarray*', 'displaymath', 'math',
]);

const remote = Annotation.define();

// ---------- mode (md | tex) ----------
const setModeEffect = StateEffect.define();
const modeField = StateField.define({
  create: () => 'md',
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setModeEffect)) return e.value;
    return v;
  },
});
// LaTeX files get the typeset-paper look through the class cm-tex-mode on the editor. CodeMirror rewrites the
// editor's class attribute itself (e.g. adding cm-focused on the first click), so the class has to come from
// editorAttributes; a class added with classList would be dropped on the next such update.
const modeClass = EditorView.editorAttributes.compute([modeField], (s) => (s.field(modeField) === 'tex' ? { class: 'cm-tex-mode' } : {}));

// ---------- markdown extension: $inline$, $$display$$, \( \), \[ \], \begin{align}… ----------
const MathExt = {
  defineNodes: [{ name: 'InlineMath' }, { name: 'DisplayMath' }, { name: 'MathMark' }],
  parseInline: [
    {
      name: 'Math',
      before: 'Emphasis',
      parse(cx, next, pos) {
        const elt = (type, from, to, ol, cl) =>
          cx.addElement(cx.elt(type, from, to, [cx.elt('MathMark', from, from + ol), cx.elt('MathMark', to - cl, to)]));
        if (next === 92 /* \ */) {
          const c = cx.char(pos + 1);
          if (c === 98 /* b */) {
            const m = /^\\begin\{([a-zA-Z]+\*?)\}/.exec(cx.slice(pos, Math.min(cx.end, pos + 40)));
            if (!m || !MATH_ENVS.has(m[1])) return -1;
            const endTag = `\\end{${m[1]}}`;
            const e = cx.slice(pos, cx.end).indexOf(endTag);
            if (e < 0) return -1;
            return elt('DisplayMath', pos, pos + e + endTag.length, m[0].length, endTag.length);
          }
          if (c !== 40 && c !== 91) return -1;
          const close = c === 40 ? '\\)' : '\\]';
          const e = cx.slice(pos + 2, cx.end).indexOf(close);
          if (e <= 0) return -1;
          return elt(c === 40 ? 'InlineMath' : 'DisplayMath', pos, pos + 2 + e + 2, 2, 2);
        }
        if (next !== 36 /* $ */) return -1;
        if (cx.char(pos + 1) === 36) {
          const e = cx.slice(pos + 2, cx.end).indexOf('$$');
          if (e <= 0) return -1;
          return elt('DisplayMath', pos, pos + 2 + e + 2, 2, 2);
        }
        const first = cx.char(pos + 1);
        if (first === 32 || first === 10 || first === 9 || first < 0) return -1;
        let i = pos + 1;
        for (; i < cx.end; i++) {
          const c = cx.char(i);
          if (c === 10) return -1;
          if (c === 92) { i++; continue; }
          if (c === 36) break;
        }
        if (i >= cx.end || cx.char(i - 1) === 32) return -1;
        const nx = cx.char(i + 1);
        if (nx >= 48 && nx <= 57) return -1; // "$5 and $6" is money, not math
        return elt('InlineMath', pos, i + 1, 1, 1);
      },
    },
  ],
};

function getTree(state) {
  return ensureSyntaxTree(state, state.doc.length, 200) || syntaxTree(state);
}

// Turn a math source range into a render description.
function mathInfo(doc, from, to, open, close, display) {
  const text = doc.sliceString(from, to);
  const env = /^\\begin\{([a-zA-Z]+)(\*?)\}/.exec(text);
  const m = {
    from, to, open, close, display,
    inner: text.slice(open, text.length - close),
    env: env ? env[1] + env[2] : null,
    envBase: env ? env[1] : null,
    star: env ? env[2] === '*' : false,
  };
  m.tex = numberMath(m, null).tex;
  const lf = doc.lineAt(from), lt = doc.lineAt(to);
  m.block = display && doc.sliceString(lf.from, from).trim() === '' && doc.sliceString(to, lt.to).replace(/%.*/, '').trim() === '';
  m.bfrom = m.block ? lf.from : from;
  m.bto = m.block ? lt.to : to;
  return m;
}

// Split the body of an align-like environment into rows at top-level "\\".
function splitRows(s) {
  const rows = [];
  let depth = 0, envd = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      if (s.startsWith('\\begin{', i)) envd++;
      else if (s.startsWith('\\end{', i)) envd--;
      else if (s[i + 1] === '\\' && depth === 0 && envd === 0) {
        rows.push(s.slice(start, i));
        i += 2;
        if (s[i] === '[') { const c2 = s.indexOf(']', i); if (c2 > 0) i = c2 + 1; }
        start = i;
        i--;
        continue;
      }
      i++;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  rows.push(s.slice(start));
  return rows;
}

// LaTeX-style numbering: returns KaTeX source with \tag{n} and the labels it defines.
// `next` hands out the next equation number (null = don't number).
const NONUM = /\\(nonumber|notag)(?![a-zA-Z])/;
function numberMath(m, next) {
  const labels = [];
  const lab = (s, n) => { for (const x of s.matchAll(/\\label\{([^}]*)\}/g)) labels.push([x[1], n]); };
  const clean = (s) => s.replace(/\\label\{[^}]*\}/g, '').replace(/\\(nonumber|notag)(?![a-zA-Z])/g, '');
  if (!m.env) return { tex: m.inner, labels };
  const b = m.envBase, numbered = !m.star && !!next;
  if (b === 'displaymath' || b === 'math') return { tex: clean(m.inner), labels };
  if (b === 'equation') {
    let t = clean(m.inner);
    if (numbered && !NONUM.test(m.inner) && !/\\tag\{/.test(m.inner)) {
      const n = next();
      lab(m.inner, n);
      t += ` \\tag{${n}}`;
    }
    return { tex: t, labels };
  }
  if (b === 'alignat') return { tex: `\\begin{alignat*}${clean(m.inner)}\\end{alignat*}`, labels };
  const target = b === 'gather' || b === 'multline' ? 'gather*' : 'align*';
  let rows = splitRows(m.inner);
  while (rows.length > 1 && !rows[rows.length - 1].trim()) rows.pop();
  rows = rows.map((r, i) => {
    let t = clean(r);
    if (numbered && !NONUM.test(r) && !/\\tag\{/.test(r) && (b !== 'multline' || i === rows.length - 1)) {
      const n = next();
      lab(r, n);
      t += ` \\tag{${n}}`;
    }
    return t;
  });
  return { tex: `\\begin{${target}}${rows.join('\\\\')}\\end{${target}}`, labels };
}

function findMathMd(state) {
  const out = [];
  getTree(state).iterate({
    enter(n) {
      if (n.name !== 'InlineMath' && n.name !== 'DisplayMath') return;
      const marks = n.node.getChildren('MathMark');
      const open = marks.length ? marks[0].to - marks[0].from : 1;
      const close = marks.length > 1 ? marks[marks.length - 1].to - marks[marks.length - 1].from : open;
      const m = mathInfo(state.doc, n.from, n.to, open, close, n.name === 'DisplayMath');
      if (/\n[ \t]*>/.test(m.inner)) {
        m.inner = m.inner.replace(/(^|\n)[ \t]*>[ \t]?/g, '$1');
        m.tex = numberMath(m, null).tex;
      }
      out.push(m);
      return false;
    },
  });
  let eq = 0;
  for (const m of out) m.tex = numberMath(m, () => String(++eq)).tex;
  return out;
}

// ---------- LaTeX scanning ----------
const texCache = new WeakMap();
function scanTex(state) {
  const doc = state.doc;
  if (texCache.has(doc)) return texCache.get(doc);
  const text = doc.toString();
  const n = text.length;
  const math = [], comments = [], disabled = [];
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '\\') {
      const nx = text[i + 1];
      // \iffalse … \fi and \begin{comment} … \end{comment}: left out of the PDF
      if (nx === 'i' && /^\\iffalse(?![a-zA-Z])/.test(text.slice(i, i + 9))) {
        const re = /%[^\n]*|\\(if[a-zA-Z]*|fi)(?![a-zA-Z])/g;
        re.lastIndex = i + 8;
        let depth = 1, end = n, m;
        while ((m = re.exec(text))) {
          if (!m[1]) continue; // inside a % comment
          if (m[1] === 'fi') { if (--depth === 0) { end = m.index + 3; break; } }
          else depth++;
        }
        disabled.push([i, end, 'iffalse']);
        i = end;
        continue;
      }
      if (nx === 'b' && text.startsWith('\\begin{comment}', i)) {
        const e = text.indexOf('\\end{comment}', i + 15);
        const end = e < 0 ? n : e + 13;
        disabled.push([i, end, 'comment']);
        i = end;
        continue;
      }
      if (nx === 'b' && text.startsWith('\\begin{', i)) {
        const m = /^\\begin\{([a-zA-Z]+\*?)\}/.exec(text.slice(i, i + 40));
        if (m && MATH_ENVS.has(m[1])) {
          const endTag = `\\end{${m[1]}}`;
          const e = text.indexOf(endTag, i + m[0].length);
          if (e >= 0) {
            const to = e + endTag.length;
            math.push(mathInfo(doc, i, to, m[0].length, endTag.length, true));
            i = to;
            continue;
          }
        }
      }
      if (nx === '(' || nx === '[') {
        const close = nx === '(' ? '\\)' : '\\]';
        const e = text.indexOf(close, i + 2);
        if (e > i + 2) {
          math.push(mathInfo(doc, i, e + 2, 2, 2, nx === '['));
          i = e + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (c === '%') {
      let e = text.indexOf('\n', i);
      if (e < 0) e = n;
      comments.push([i, e]);
      i = e;
      continue;
    }
    if (c === '$') {
      if (text[i + 1] === '$') {
        const e = text.indexOf('$$', i + 2);
        if (e > i + 2) {
          math.push(mathInfo(doc, i, e + 2, 2, 2, true));
          i = e + 2;
          continue;
        }
        i += 2;
        continue;
      }
      let j = i + 1;
      for (; j < n; j++) {
        const d = text[j];
        if (d === '\\') { j++; continue; }
        if (d === '$') break;
        if (d === '\n' && text[j + 1] === '\n') { j = n; break; }
      }
      if (j < n && j > i + 1) {
        math.push(mathInfo(doc, i, j + 1, 1, 1, false));
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  const res = { math, comments, disabled, text };
  texCache.set(doc, res);
  return res;
}

function findMath(state) {
  return state.field(modeField) === 'tex' ? texModel(state).math : findMathMd(state);
}

function renderTex(el, tex, display) {
  const clean = stripMarkup(tex).replace(/\\label\{[^}]*\}/g, '').replace(/\\(nonumber|notag)(?![a-zA-Z])/g, '');
  try {
    katex.render(clean, el, { displayMode: display, throwOnError: false, strict: 'ignore', trust: false });
  } catch {
    el.textContent = tex;
  }
}

class MathWidget extends WidgetType {
  constructor(tex, display, block) {
    super();
    this.tex = tex;
    this.display = display;
    this.block = block;
  }
  eq(o) {
    return o.tex === this.tex && o.display === this.display && o.block === this.block;
  }
  toDOM(view) {
    const el = document.createElement(this.block ? 'div' : 'span');
    el.className = 'cm-math' + (this.block ? ' cm-math-block' : '');
    el.title = 'Click to edit · Enter to finish';
    renderTex(el, this.tex, this.display);
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (view.state.readOnly) return;
      let pos;
      try { pos = view.posAtDOM(el); } catch { return; }
      const ms = findMath(view.state);
      const m = ms.find((x) => x.bfrom === pos || x.from === pos) || ms.find((x) => pos >= x.bfrom && pos <= x.bto);
      if (!m) return;
      view.dispatch({ selection: { anchor: m.to - m.close }, scrollIntoView: true });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class MathPreview extends WidgetType {
  constructor(tex, display, block) {
    super();
    this.tex = tex;
    this.display = display;
    this.block = block;
  }
  eq(o) {
    return o.tex === this.tex && o.display === this.display && o.block === this.block;
  }
  toDOM() {
    if (this.block) {
      const d = document.createElement('div');
      d.className = 'cm-math-preview';
      renderTex(d, this.tex, true);
      return d;
    }
    const wrap = document.createElement('span');
    wrap.className = 'cm-math-pop';
    const inner = document.createElement('span');
    inner.className = 'cm-math-pop-inner';
    renderTex(inner, this.tex, this.display);
    const hint = document.createElement('span');
    hint.className = 'cm-math-hint';
    hint.textContent = 'Enter ↵ to finish';
    inner.appendChild(hint);
    wrap.appendChild(inner);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class TextWidget extends WidgetType {
  constructor(text, cls) { super(); this.text = text; this.cls = cls; }
  eq(o) { return o.text === this.text && o.cls === this.cls; }
  toDOM() {
    const s = document.createElement('span');
    s.className = this.cls;
    s.textContent = this.text;
    return s;
  }
}

// ---------- tracked changes (review) ----------
const setReviewEffect = StateEffect.define();
class DelWidget extends WidgetType {
  constructor(text, idx, cls = 'cm-del') { super(); this.text = text; this.idx = idx; this.cls = cls; }
  eq(o) { return o.text === this.text && o.idx === this.idx && o.cls === this.cls; }
  toDOM() {
    const s = document.createElement('span');
    s.className = this.cls;
    s.dataset.h = this.idx;
    s.textContent = /^\s+$/.test(this.text) ? this.text.replace(/\n/g, '↵\n').replace(/ /g, '·') : this.text;
    return s;
  }
}
class HunkCtl extends WidgetType {
  constructor(idx, onResolve) { super(); this.idx = idx; this.onResolve = onResolve; }
  eq(o) { return o.idx === this.idx; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-hunkctl';
    s.dataset.h = this.idx;
    for (const [act, label, title] of [['accept', '✓', 'Accept this change'], ['reject', '✕', 'Reject this change']]) {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.dataset.act = act;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => this.onResolve(this.idx, act === 'accept'));
      s.appendChild(b);
    }
    return s;
  }
  ignoreEvent() { return true; }
}
const reviewField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setReviewEffect)) return e.value;
    if (v && tr.docChanged)
      return { deco: v.deco.map(tr.changes), ranges: v.ranges.map(([a, b]) => [tr.changes.mapPos(a, -1), tr.changes.mapPos(b, 1)]) };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => (v ? v.deco : Decoration.none)),
});

// The logical change being reviewed: all its places outlined and numbered, the place shown outlined more strongly.
// value: { orders: [hunk order], cur: hunk order, n } (orders index the reviewField ranges).
const setPlaceFocusEffect = StateEffect.define();
class PlaceBadge extends WidgetType {
  constructor(k, n, cur) { super(); this.k = k; this.n = n; this.cur = cur; }
  eq(o) { return o.k === this.k && o.n === this.n && o.cur === this.cur; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-place-badge' + (this.cur ? ' cur' : '');
    s.textContent = this.n > 1 ? `${this.k}/${this.n}` : '▸';
    s.title = this.n > 1 ? `Place ${this.k} of ${this.n} of this change` : 'The change being reviewed';
    return s;
  }
  ignoreEvent() { return true; }
}
const placeFocusField = StateField.define({
  create: () => Decoration.none,
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setReviewEffect)) return Decoration.none;
      if (e.is(setPlaceFocusEffect)) {
        const f = e.value, rv = tr.state.field(reviewField, false);
        if (!f || !rv) return Decoration.none;
        const d = [];
        f.orders.forEach((o, k) => {
          const r = rv.ranges[o];
          if (!r) return;
          const cur = o === f.cur;
          d.push(Decoration.widget({ widget: new PlaceBadge(k + 1, f.orders.length, cur), side: -2 }).range(r[0]));
          if (r[1] > r[0]) d.push(Decoration.mark({ class: cur ? 'cm-place-cur' : 'cm-place-other' }).range(r[0], r[1]));
        });
        return Decoration.set(d, true);
      }
    }
    return tr.docChanged ? v.map(tr.changes) : v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------- changes relative to the baseline (a fixed reference version) ----------
// Drawn differently from Claude's pending changes: no fill, a teal underline for text that is new since the
// baseline, the baseline's removed text struck through in small grey, and a teal bar in the left margin.
const setBaselineEffect = StateEffect.define();
const BL_SHORT = 90;
class BlDelWidget extends WidgetType {
  // block: whole lines of the baseline were removed -> shown as a line of their own
  constructor(text, idx, block = false) { super(); this.text = text; this.idx = idx; this.block = block; }
  eq(o) { return o.text === this.text && o.idx === this.idx && o.block === this.block; }
  toDOM() {
    const s = document.createElement(this.block ? 'div' : 'span');
    s.className = this.block ? 'cm-bl-del cm-bl-del-block' : 'cm-bl-del';
    s.dataset.b = this.idx;
    // inline: show removed line breaks as ¶ so the surrounding line isn't broken apart
    const t = this.block ? this.text.replace(/^\n+|\s+$/g, '') : this.text.replace(/[ \t]*\n+[ \t]*/g, ' ¶ ').replace(/^ | $/g, '');
    if (/^\s+$/.test(t)) {
      s.classList.add('cm-bl-del-ws');
      s.textContent = t.includes('\n') ? '¶' : '·';
      s.title = t.includes('\n') ? 'A line break of the baseline was removed here' : 'A space of the baseline was removed here';
      return s;
    }
    if (t.length <= BL_SHORT) { s.textContent = t; return s; }
    const head = document.createElement('span');
    head.textContent = t.slice(0, 60).replace(/\s+\S*$/, '') + ' … ';
    const more = document.createElement('button');
    more.className = 'cm-bl-more';
    const words = t.trim().split(/\s+/).length;
    more.textContent = `${words} words removed`;
    more.title = 'Show the whole removed passage';
    more.addEventListener('mousedown', (e) => e.preventDefault());
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = s.classList.toggle('open');
      head.textContent = open ? t : t.slice(0, 60).replace(/\s+\S*$/, '') + ' … ';
      more.textContent = open ? 'collapse' : `${words} words removed`;
    });
    s.append(head, more);
    return s;
  }
  ignoreEvent(e) { return e.type === 'mousedown' || e.type === 'click'; }
}
const baselineField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setBaselineEffect)) return e.value;
    if (v && tr.docChanged)
      return {
        deco: v.deco.map(tr.changes),
        items: v.items.map((it) => {
          const from = tr.changes.mapPos(it.from, 1), to = Math.max(from, tr.changes.mapPos(it.to, -1));
          return { ...it, from, to };
        }),
      };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => (v ? v.deco : Decoration.none)),
});

// ---------- comment / message highlights ----------
const setAnnotationsEffect = StateEffect.define();
const annotationsField = StateField.define({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects)
      if (e.is(setAnnotationsEffect)) {
        const len = tr.state.doc.length;
        v = Decoration.set(
          e.value
            .filter((a) => a.from < a.to && a.to <= len)
            .map((a) => Decoration.mark({ class: 'cm-comment ' + (a.cls || '') }).range(a.from, a.to)),
          true
        );
      }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------- live preview ----------
const hide = Decoration.replace({});

// Markdown/LaTeX syntax around the cursor is revealed only while the user is working in the editor
// (it has focus, or the search bar is open) — so a freshly opened file shows no stray # or ** at the cursor.
const setFocusEffect = StateEffect.define();
const focusField = StateField.define({
  create: () => false,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setFocusEffect)) return e.value;
    return v;
  },
});
const focusTracker = EditorView.focusChangeEffect.of((_state, focusing) => setFocusEffect.of(focusing));
const editing = (state) => state.field(focusField, false) || searchPanelOpen(state);

function previewContext(state) {
  const sel = editing(state) ? state.selection.ranges : [];
  const review = state.field(reviewField, false);
  const changed = review ? review.ranges : [];
  const doc = state.doc;
  const ctx = {
    doc,
    touchesChange: (a, b) => changed.some(([x, y]) => a <= y && b >= x),
    selTouches: (a, b) => sel.some((r) => r.from <= b && r.to >= a),
    selInside: (a, b) => sel.some((r) => (r.empty ? r.from > a && r.from < b : r.from < b && r.to > a)),
  };
  ctx.lineActive = (pos) => {
    const l = doc.lineAt(pos);
    return ctx.selTouches(l.from, l.to);
  };
  return ctx;
}

function mathDecos(math, ctx, decos) {
  for (const m of math) {
    if (ctx.touchesChange(m.bfrom, m.bto)) continue;
    if (ctx.selInside(m.bfrom, m.bto)) {
      decos.push(Decoration.mark({ class: 'cm-math-src' }).range(m.from, m.to));
      if (m.block) decos.push(Decoration.widget({ widget: new MathPreview(m.tex, true, true), block: true, side: 1 }).range(m.bto));
      else decos.push(Decoration.widget({ widget: new MathPreview(m.tex, m.display, false), side: 1 }).range(m.to));
    } else if (m.block) {
      decos.push(Decoration.replace({ widget: new MathWidget(m.tex, true, true), block: true }).range(m.bfrom, m.bto));
    } else {
      decos.push(Decoration.replace({ widget: new MathWidget(m.tex, m.display, false) }).range(m.from, m.to));
    }
  }
}

// ---------- colored boxes:  ::: green Optional title  …  ::: ----------
const BOX_COLORS = ['blue', 'green', 'yellow', 'orange', 'red', 'purple', 'gray'];
const BOX_OPEN = /^\s*:::+\s*(.*?)\s*$/;
function findBoxes(doc) {
  const boxes = [], stack = [];
  let fence = null;
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln), t = line.text;
    const f = /^\s*(```+|~~~+)/.exec(t);
    if (f) { if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = null; continue; }
    if (fence) continue;
    const m = BOX_OPEN.exec(t);
    if (!m) continue;
    if (!m[1]) {
      // a bare ::: closes the innermost open box
      const b = stack.pop();
      if (b) { b.close = line; boxes.push(b); }
      continue;
    }
    const words = m[1].split(/\s+/);
    let color = words[0].toLowerCase().replace(/^\{?\.?/, '').replace(/\}$/, '');
    if (color === 'grey') color = 'gray';
    const known = BOX_COLORS.includes(color);
    stack.push({ open: line, close: null, color: known ? color : 'blue', title: known ? words.slice(1).join(' ') : m[1], depth: stack.length });
  }
  for (const b of stack) boxes.push(b); // unclosed boxes run to the end of the document
  return boxes;
}
function boxDecos(state, ctx, decos) {
  const { doc, lineActive, touchesChange } = ctx;
  const boxes = findBoxes(doc);
  if (!boxes.length) return;
  // innermost box decides a line's color
  const lineBox = new Map();
  for (const b of boxes.sort((x, y) => x.depth - y.depth)) {
    const last = b.close ? b.close.number : doc.lines;
    for (let ln = b.open.number; ln <= last; ln++) lineBox.set(ln, b);
  }
  for (const [ln, b] of lineBox) {
    const first = ln === b.open.number, last = b.close ? ln === b.close.number : ln === doc.lines;
    decos.push(Decoration.line({ class: `cm-box cm-box-${b.color}${first ? ' cm-box-first' : ''}${last ? ' cm-box-last' : ''}${((first && !b.title) || (b.close && ln === b.close.number)) && !lineActive(doc.line(ln).from) ? ' cm-box-fence' : ''}` }).range(doc.line(ln).from));
  }
  for (const b of boxes) {
    for (const [line, isOpen] of [[b.open, true], [b.close, false]]) {
      if (!line || line.to === line.from || lineActive(line.from) || touchesChange(line.from, line.to)) continue;
      const html = isOpen && b.title ? texInline(b.title) : '';
      decos.push(Decoration.replace({ widget: new HtmlWidget(html, isOpen ? 'cm-box-title' : 'cm-box-end') }).range(line.from, line.to));
    }
  }
}

function buildMdPreview(state) {
  const decos = [];
  const ctx = previewContext(state);
  const { doc, touchesChange, selTouches, lineActive } = ctx;
  const mdMath = findMathMd(state);
  // Display math inside a box stays part of the box's lines (a block widget would break the box apart).
  const inBox = new Set();
  for (const b of findBoxes(doc)) for (let ln = b.open.number; ln <= (b.close ? b.close.number : doc.lines); ln++) inBox.add(ln);
  if (inBox.size)
    for (const m of mdMath)
      if (m.block && inBox.has(doc.lineAt(m.from).number)) { m.block = false; m.bfrom = m.from; m.bto = m.to; }
  mathDecos(mdMath, ctx, decos);
  boxDecos(state, ctx, decos);
  markupDecos(state, ctx, decos, mdMath, (a, b, spec) => { if (b > a) decos.push(Decoration.replace(spec).range(a, b)); return true; });
  getTree(state).iterate({
    enter(n) {
      const name = n.name;
      if (name === 'InlineMath' || name === 'DisplayMath') return false;
      const hd = /^ATXHeading(\d)$/.exec(name);
      if (hd) {
        decos.push(Decoration.line({ class: `cm-h cm-h${hd[1]}` }).range(doc.lineAt(n.from).from));
        return;
      }
      if (name === 'HeaderMark') {
        if (lineActive(n.from) || touchesChange(n.from, n.to)) return;
        const parent = n.node.parent;
        if (!parent || !/^ATXHeading/.test(parent.name)) return;
        const end = doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
        if (end > n.from) decos.push(hide.range(n.from, end));
        return;
      }
      if (name === 'Blockquote' || name === 'FencedCode' || name === 'CodeBlock') {
        const cls = name === 'Blockquote' ? 'cm-quote' : 'cm-codeblock';
        const first = doc.lineAt(n.from).number, last = doc.lineAt(Math.max(n.from, n.to - (doc.sliceString(n.to - 1, n.to) === '\n' ? 1 : 0))).number;
        for (let ln = first; ln <= last; ln++) {
          let c = cls;
          if (name === 'Blockquote') c += (ln === first ? ' cm-quote-first' : '') + (ln === last ? ' cm-quote-last' : '');
          decos.push(Decoration.line({ class: c }).range(doc.line(ln).from));
        }
        return name === 'Blockquote' ? undefined : false;
      }
      if (name === 'ListMark') {
        // "- item" / "* item" -> a bullet (• ◦ ▪ by depth), "1. item" keeps its number; wrapped lines hang under the text.
        const item = n.node.parent, list = item && item.parent;
        if (!list || (list.name !== 'BulletList' && list.name !== 'OrderedList')) return;
        const l = doc.lineAt(n.from);
        let depth = 0;
        for (let x = list; x; x = x.parent) if (x.name === 'BulletList' || x.name === 'OrderedList') depth++;
        decos.push(Decoration.line({ class: `cm-li cm-li-d${Math.min(depth, 4)}` }).range(l.from));
        if (lineActive(n.from) || touchesChange(l.from, n.to)) return;
        const prefix = doc.sliceString(l.from, n.from);
        if (!/^[\s>]*$/.test(prefix)) return;
        const start = prefix.trim() === '' ? l.from : n.from;
        const end = doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
        const ordered = list.name === 'OrderedList';
        const mark = ordered ? doc.sliceString(n.from, n.to) : ['•', '◦', '▪', '•'][(depth - 1) % 4];
        decos.push(Decoration.replace({ widget: new HtmlWidget(escHtml(mark), ordered ? 'cm-li-mark cm-li-num' : 'cm-li-mark') }).range(start, end));
        return;
      }
      if (name === 'QuoteMark') {
        if (lineActive(n.from) || touchesChange(n.from, n.to) || mdMath.some((m) => n.from >= m.from && n.to <= m.to)) return;
        const end = doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
        decos.push(hide.range(n.from, end));
        return;
      }
      if (name === 'EmphasisMark' || name === 'CodeMark' || name === 'StrikethroughMark') {
        const parent = n.node.parent;
        if (!parent || parent.name === 'FencedCode') return;
        if (selTouches(parent.from, parent.to) || touchesChange(parent.from, parent.to)) return;
        decos.push(hide.range(n.from, n.to));
        return;
      }
      if (name === 'Image') {
        if (selTouches(n.from, n.to) || touchesChange(n.from, n.to)) return false;
        const node = n.node;
        const urlN = node.getChild('URL');
        if (!urlN) return false;
        const src = doc.sliceString(urlN.from, urlN.to).trim().replace(/^<|>$/g, '');
        const marks = node.getChildren('LinkMark');
        const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from).trim() : '';
        // Optional size, pandoc style: ![caption](fig.png){width=60%}
        let end = n.to, width = '';
        const attr = /^\{[^}]*?width\s*=\s*([\d.]+(?:%|px))[^}]*\}/.exec(doc.sliceString(n.to, n.to + 80));
        if (attr) { width = attr[1]; end = n.to + attr[0].length; }
        const l = doc.lineAt(n.from);
        const alone = doc.sliceString(l.from, n.from).trim() === '' && doc.sliceString(end, l.to).trim() === '';
        if (alone) decos.push(Decoration.replace({ widget: new ImageWidget(src, width, alt, true), block: true }).range(l.from, l.to));
        else decos.push(Decoration.replace({ widget: new ImageWidget(src, width, alt, false) }).range(n.from, end));
        return false;
      }
      if (name === 'Link') {
        if (selTouches(n.from, n.to) || touchesChange(n.from, n.to)) return false;
        const node = n.node;
        const marks = node.getChildren('LinkMark');
        const url = node.getChild('URL');
        if (marks.length >= 2) {
          decos.push(hide.range(marks[0].from, marks[0].to));
          decos.push(hide.range(marks[1].from, url ? n.to : marks[1].to));
          decos.push(Decoration.mark({ class: 'cm-link-text' }).range(marks[0].to, marks[1].from));
        }
        return false;
      }
    },
  });
  return Decoration.set(decos, true);
}

const TEX_STYLES = { textbf: 'cm-tex-bf', emph: 'cm-tex-it', textit: 'cm-tex-it', texttt: 'cm-tex-tt', underline: 'cm-tex-ul', textsc: 'cm-tex-sc', textrm: '', textsf: 'cm-tex-sf' };

function matchBrace(text, open) {
  let depth = 0;
  const lim = Math.min(text.length, open + 20000);
  for (let i = open; i < lim; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

// ---------- LaTeX document model (numbering, labels, environments) ----------
const THM_DEFAULTS = {
  theorem: 'Theorem', lemma: 'Lemma', proposition: 'Proposition', corollary: 'Corollary', definition: 'Definition',
  remark: 'Remark', example: 'Example', conjecture: 'Conjecture', claim: 'Claim', exercise: 'Exercise', note: 'Note',
  problem: 'Problem', question: 'Question', notation: 'Notation', assumption: 'Assumption', fact: 'Fact', observation: 'Observation',
};
const THM_ITALIC = new Set(['Theorem', 'Lemma', 'Proposition', 'Corollary', 'Conjecture', 'Claim', 'Fact']);
const LIST_ENVS = new Set(['itemize', 'enumerate', 'description', 'thebibliography']);
const SIMPLE_ENVS = new Set(['abstract', 'center', 'quote', 'quotation', 'verse', 'flushleft', 'flushright']);
const SEC_LEVEL = { part: 0, chapter: 0, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 };

const roman = (n) => {
  const v = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = '';
  for (const [k, r] of v) while (n >= k) { s += r; n -= k; }
  return s;
};
const alpha = (n) => String.fromCharCode(96 + (((n - 1) % 26) + 1));
const enumLabel = (n, d) => [String(n), alpha(n), roman(n), alpha(n).toUpperCase()][(d - 1) % 4];
const enumMarker = (n, d) => [`${n}.`, `(${alpha(n)})`, `${roman(n)}.`, `${alpha(n).toUpperCase()}.`][(d - 1) % 4];
const today = () => new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
const escHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LATEX_HTML = '<span class="cm-tex-logo">L<sup>a</sup>T<sub>e</sub>X</span>';
const TEX_HTML = '<span class="cm-tex-logo">T<sub>e</sub>X</span>';

// Small TeX-to-HTML converter for titles, authors, theorem names, description terms.
function texInline(s) {
  let out = '', last = 0, m;
  const re = /\$([^$]+)\$|\\(textbf|emph|textit|texttt|textsc|underline|mathrm)\{((?:[^{}]|\{[^{}]*\})*)\}|\\\\(?:\[[^\]]*\])?|\\and(?![a-zA-Z])|\\thanks\{(?:[^{}]|\{[^{}]*\})*\}|\\today(?![a-zA-Z])|\\LaTeX(?![a-zA-Z])|\\TeX(?![a-zA-Z])|---|--|``|''|~|\\[a-zA-Z]+\*?|[{}]/g;
  while ((m = re.exec(s))) {
    out += escHtml(s.slice(last, m.index));
    last = re.lastIndex;
    const t = m[0];
    if (m[1] != null) {
      try { out += katex.renderToString(m[1], { throwOnError: false }); } catch { out += escHtml(t); }
    } else if (m[2]) {
      const tag = { textbf: 'b', emph: 'i', textit: 'i', texttt: 'code', textsc: 'span', underline: 'u', mathrm: 'span' }[m[2]];
      out += `<${tag}>${texInline(m[3])}</${tag}>`;
    } else if (t.startsWith('\\\\')) out += '<br>';
    else if (t === '\\and') out += '</span><span class="cm-tex-author">';
    else if (t === '\\today') out += escHtml(today());
    else if (t === '\\LaTeX') out += LATEX_HTML;
    else if (t === '\\TeX') out += TEX_HTML;
    else if (t === '---') out += '—';
    else if (t === '--') out += '–';
    else if (t === '``') out += '“';
    else if (t === "''") out += '”';
    else if (t === '~') out += '&nbsp;';
  }
  return out + escHtml(s.slice(last));
}

const modelCache = new WeakMap();
function texModel(state) {
  const doc = state.doc;
  if (modelCache.has(doc)) return modelCache.get(doc);
  const { math, comments, disabled, text } = scanTex(state);
  const mask = new Uint8Array(text.length + 1);
  for (const m of math) mask.fill(1, m.from, m.to);
  for (const [a, b] of comments) mask.fill(1, a, b);
  // nothing inside \iffalse … \fi counts: no sections (outline, numbering), environments, labels, …
  for (const [a, b] of disabled) mask.fill(1, a, b);
  const M = {
    math, comments, disabled, text, mask, sections: [], envs: [], items: [], labels: {}, labelRanges: [], footnotes: [],
    captions: [], cites: {}, meta: {}, metaPos: {}, thmDefs: {}, beginDoc: null, endDoc: null, maketitle: [],
  };
  for (const [k, v] of Object.entries(THM_DEFAULTS)) M.thmDefs[k] = { label: v, counter: k, numbered: true, within: null };
  for (const key of ['title', 'author', 'date']) {
    const r = new RegExp('\\\\' + key + '\\s*\\{', 'g');
    let mm;
    while ((mm = r.exec(text))) {
      if (mask[mm.index]) continue;
      const open = mm.index + mm[0].length - 1;
      const close = matchBrace(text, open);
      if (close > 0) { M.meta[key] = text.slice(open + 1, close); M.metaPos[key] = open + 1; break; }
    }
  }
  const thmRe = /\\newtheorem(\*?)\{([^}]*)\}(?:\[([^\]]*)\])?\{([^}]*)\}(?:\[([^\]]*)\])?/g;
  let tm;
  while ((tm = thmRe.exec(text)))
    if (!mask[tm.index]) {
      const shared = tm[3] && M.thmDefs[tm[3]];
      M.thmDefs[tm[2]] = { label: tm[4], counter: tm[3] || tm[2], numbered: tm[1] !== '*', within: shared ? shared.within : tm[5] || null };
    }
  let bibN = 0;
  const bibRe = /\\bibitem(?:\[[^\]]*\])?\{([^}]*)\}/g;
  while ((tm = bibRe.exec(text))) if (!mask[tm.index]) M.cites[tm[1]] = ++bibN;

  const events = math.map((m) => ({ pos: m.from, m }));
  const re = /\\(begin|end)\{([a-zA-Z]+\*?)\}|\\(part|chapter|section|subsection|subsubsection|paragraph)(\*?)\s*\{|\\item(?![a-zA-Z])|\\bibitem(?![a-zA-Z])|\\label\{([^}]*)\}|\\caption\{|\\footnote\{|\\maketitle(?![a-zA-Z])/g;
  let mm;
  while ((mm = re.exec(text))) if (!mask[mm.index]) events.push({ pos: mm.index, mm });
  events.sort((a, b) => a.pos - b.pos);

  const counters = {}, sec = [0, 0, 0, 0], stack = [];
  let eq = 0, fn = 0, fig = 0, tab = 0, lastTarget = null;
  const nextEq = () => String(++eq);
  const innermost = (pred) => { for (let i = stack.length - 1; i >= 0; i--) if (pred(stack[i])) return stack[i]; return null; };

  for (const ev of events) {
    if (ev.m) {
      const r = numberMath(ev.m, nextEq);
      ev.m.tex = r.tex;
      for (const [k, v] of r.labels) M.labels[k] = { num: v, kind: 'Equation', eq: true };
      continue;
    }
    const m = ev.mm, pos = ev.pos, s = m[0];
    if (m[1] === 'begin') {
      const name = m[2], base = name.replace('*', '');
      let end = pos + s.length, opt = null;
      if (text[end] === '[') {
        const c = matchBracket(text, end);
        if (c > 0) { opt = text.slice(end + 1, c); end = c + 1; }
      }
      if (base === 'thebibliography' && text[end] === '{') { const c = matchBrace(text, end); if (c > 0) end = c + 1; }
      if (base === 'document') M.beginDoc = { from: pos, to: end };
      const env = { name, base, beginFrom: pos, beginTo: end, opt };
      const def = M.thmDefs[base];
      if (LIST_ENVS.has(base)) {
        env.kind = 'list';
        env.listDepth = stack.filter((e) => e.kind === 'list').length + 1;
        env.count = 0;
      } else if (def) {
        env.kind = 'thm';
        env.label = def.label;
        env.italic = THM_ITALIC.has(def.label);
        if (def.numbered && !name.endsWith('*')) {
          counters[def.counter] = (counters[def.counter] || 0) + 1;
          const lvl = def.within ? SEC_LEVEL[def.within] : 0;
          env.number = (lvl ? sec.slice(0, lvl).join('.') + '.' : '') + counters[def.counter];
        }
        lastTarget = { num: env.number || '', kind: def.label };
      } else if (base === 'proof') env.kind = 'proof';
      else if (SIMPLE_ENVS.has(base)) env.kind = base;
      else if (base === 'figure' || base === 'table') env.kind = 'float';
      else if (base === 'document') env.kind = 'document';
      else env.kind = 'other';
      stack.push(env);
      continue;
    }
    if (m[1] === 'end') {
      const name = m[2];
      if (name === 'document') M.endDoc = { from: pos, to: pos + s.length };
      for (let i = stack.length - 1; i >= 0; i--)
        if (stack[i].name === name) {
          Object.assign(stack[i], { endFrom: pos, endTo: pos + s.length });
          M.envs.push(stack[i]);
          stack.length = i;
          break;
        }
      continue;
    }
    if (m[3]) {
      const open = pos + s.length - 1, close = matchBrace(text, open);
      if (close < 0) continue;
      const level = SEC_LEVEL[m[3]], star = m[4] === '*';
      let number = '';
      if (!star && level >= 1 && level <= 3) {
        sec[level - 1]++;
        for (let k = level; k < 4; k++) sec[k] = 0;
        for (const d of Object.values(M.thmDefs)) if (d.within && SEC_LEVEL[d.within] >= level) counters[d.counter] = 0;
        number = sec.slice(0, level).join('.');
      }
      M.sections.push({ from: pos, open, close, level, number });
      lastTarget = { num: number, kind: 'Section' };
      continue;
    }
    if (s === '\\item' || s === '\\bibitem') {
      const list = innermost((e) => e.kind === 'list');
      let end = pos + s.length, opt = null;
      if (text[end] === '[') {
        const c = matchBracket(text, end);
        if (c > 0) { opt = text.slice(end + 1, c); end = c + 1; }
      }
      let marker = '•', kind = 'bullet';
      const d = list ? list.listDepth : 1;
      if (s === '\\bibitem') {
        if (text[end] === '{') {
          const c = matchBrace(text, end);
          if (c > 0) { marker = `[${M.cites[text.slice(end + 1, c)] || '?'}]`; end = c + 1; }
        }
        kind = 'bib';
      } else if (list) {
        if (opt != null) { marker = opt; kind = list.base === 'description' ? 'desc' : 'custom'; }
        else if (list.base === 'enumerate') {
          list.count++;
          marker = enumMarker(list.count, d);
          kind = 'enum';
          lastTarget = { num: enumLabel(list.count, d), kind: 'item' };
        } else if (list.base === 'description') { marker = ''; kind = 'desc'; }
        else marker = ['•', '–', '∗', '·'][(d - 1) % 4];
      }
      if (text[end] === ' ') end++;
      M.items.push({ from: pos, to: end, marker, kind, depth: d });
      continue;
    }
    if (m[5] !== undefined) {
      if (lastTarget) M.labels[m[5]] = lastTarget;
      M.labelRanges.push([pos, pos + s.length]);
      continue;
    }
    if (s === '\\caption{') {
      const open = pos + s.length - 1, close = matchBrace(text, open);
      if (close < 0) continue;
      const fl = innermost((e) => e.kind === 'float');
      const isTab = fl && fl.base === 'table';
      const num = isTab ? ++tab : ++fig;
      const kind = isTab ? 'Table' : 'Figure';
      M.captions.push({ from: pos, open, close, label: `${kind} ${num}:` });
      lastTarget = { num: String(num), kind };
      continue;
    }
    if (s === '\\footnote{') {
      const open = pos + s.length - 1, close = matchBrace(text, open);
      if (close > 0) M.footnotes.push({ from: pos, open, close, num: ++fn });
      continue;
    }
    if (s === '\\maketitle') M.maketitle.push({ from: pos, to: pos + s.length });
  }
  for (const e of stack) M.envs.push(e);
  modelCache.set(doc, M);
  return M;
}
function matchBracket(text, open) {
  let depth = 0;
  for (let i = open; i < Math.min(text.length, open + 500); i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ']' && depth === 0) return i;
  }
  return -1;
}

// ---------- widgets used by the LaTeX view ----------
class HtmlWidget extends WidgetType {
  constructor(html, cls, block = false, onClick = null) {
    super();
    this.html = html;
    this.cls = cls;
    this.block = block;
    this.onClick = onClick;
  }
  eq(o) { return o.html === this.html && o.cls === this.cls && o.block === this.block; }
  toDOM(view) {
    const el = document.createElement(this.block ? 'div' : 'span');
    el.className = this.cls;
    el.innerHTML = this.html;
    if (this.onClick) {
      el.style.cursor = 'pointer';
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (view.state.readOnly) return;
        this.onClick(view, el);
        view.focus();
      });
    }
    return el;
  }
  ignoreEvent() { return !!this.onClick; }
}
const editHere = (view, el) => {
  try { view.dispatch({ selection: { anchor: view.posAtDOM(el) }, scrollIntoView: true }); } catch {}
};
const editTitle = (view, el) => {
  const M = texModel(view.state);
  if (M.metaPos.title != null) view.dispatch({ selection: { anchor: M.metaPos.title }, scrollIntoView: true });
  else editHere(view, el);
};

let assetUrlFn = null;
// A figure: images from the project folder (PDF figures are converted to PNG by the server) or from the web.
class ImageWidget extends WidgetType {
  constructor(file, width, caption = '', block = false) { super(); this.file = file; this.width = width; this.caption = caption; this.block = block; }
  eq(o) { return o.file === this.file && o.width === this.width && o.caption === this.caption && o.block === this.block; }
  toDOM(view) {
    const wrap = document.createElement(this.block ? 'div' : 'span');
    wrap.className = 'cm-figure' + (this.block ? ' cm-figure-block' : '');
    wrap.title = `${this.file} — click to edit`;
    const web = /^(https?:|data:)/i.test(this.file);
    const url = web ? this.file : assetUrlFn ? `${assetUrlFn(this.file)}?as=img` : null;
    const fail = () => { wrap.innerHTML = `<span class="cm-tex-imgph">🖼 ${escHtml(this.file)}<br><small>image not found</small></span>`; };
    if (!url) fail();
    else {
      const img = document.createElement('img');
      img.src = url;
      img.alt = this.caption;
      if (this.width && this.width !== 'auto') img.style.width = this.width;
      img.onerror = fail;
      wrap.appendChild(img);
      if (this.caption && this.block) {
        const c = document.createElement('div');
        c.className = 'cm-figure-caption';
        c.textContent = this.caption;
        wrap.appendChild(c);
      }
    }
    wrap.addEventListener('mousedown', (e) => {
      if (view.state.readOnly) return;
      e.preventDefault();
      editHere(view, wrap);
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() { return true; }
}

const HIDE_CMDS = new Set([
  'noindent', 'indent', 'par', 'centering', 'raggedright', 'raggedleft', 'medskip', 'bigskip', 'smallskip',
  'newpage', 'clearpage', 'cleardoublepage', 'pagebreak', 'linebreak', 'newline', 'hfill', 'vfill', 'protect',
  'vspace', 'hspace', 'bibliographystyle', 'setlength', 'addtolength', 'tableofcontents', 'qedhere', 'nocite',
]);
const ARG_COUNT = { vspace: 1, hspace: 1, bibliographystyle: 1, setlength: 2, addtolength: 2, nocite: 1 };
const SYMBOLS = { ldots: '…', dots: '…', textellipsis: '…', S: '§', P: '¶', copyright: '©', textbackslash: '\\', '&': '&', ss: 'ß', LaTeX: null, TeX: null, today: null };

function buildTexPreview(state) {
  const M = texModel(state);
  const ctx = previewContext(state);
  const { doc, touchesChange, selTouches, lineActive } = ctx;
  const text = M.text;
  const decos = [];
  const claimed = [];
  const free = (a, b) => !claimed.some(([x, y]) => a < y && b > x);
  const replace = (a, b, spec = {}) => {
    if (b < a || !free(a, b) || touchesChange(a, b)) return false;
    claimed.push([a, b]);
    decos.push(Decoration.replace(spec).range(a, b));
    return true;
  };
  const lineDeco = new Map(); // line.from -> Set of classes
  const lineClass = (pos, cls) => {
    const f = doc.lineAt(pos).from;
    if (!lineDeco.has(f)) lineDeco.set(f, new Set());
    lineDeco.get(f).add(cls);
  };
  const eachLine = (from, to, fn) => {
    if (to < from) return;
    for (let p = from; p <= to; ) {
      const l = doc.lineAt(p);
      fn(l);
      p = l.to + 1;
    }
  };
  const aloneOnLine = (from, to) => {
    const l = doc.lineAt(from);
    return doc.sliceString(l.from, from).trim() === '' && to <= l.to &&
      doc.sliceString(to, l.to).replace(/%.*/, '').replace(/\\label\{[^}]*\}/g, '').trim() === '';
  };
  const hideToken = (from, to, widget = null) => {
    if (lineActive(from)) {
      decos.push(Decoration.mark({ class: 'cm-tex-env' }).range(from, to));
      return false;
    }
    const l = doc.lineAt(from);
    if (aloneOnLine(from, to)) return replace(l.from, l.to, widget ? { widget, block: true } : { block: true });
    return replace(from, to, widget ? { widget } : {});
  };
  const nextLine = (pos) => (pos < doc.length ? doc.lineAt(Math.min(doc.length, doc.lineAt(pos).to + 1)) : null);

  // 1. math (rendered / editable)
  mathDecos(M.math, ctx, decos);
  for (const m of M.math) claimed.push([m.bfrom, m.bto]);
  markupDecos(state, ctx, decos, M.math, (a, b, spec) => (b > a ? replace(a, b, spec) : true));

  // 2. preamble and the end of the document
  let bodyFrom = 0, bodyTo = doc.length;
  if (M.beginDoc) {
    const bl = doc.lineAt(M.beginDoc.from);
    bodyFrom = Math.min(doc.length, bl.to + 1);
    if (selTouches(0, bl.to) || touchesChange(0, bl.to)) eachLine(0, bl.to, (l) => lineClass(l.from, 'cm-tex-preamble'));
    else {
      const cls = /\\documentclass(?:\[[^\]]*\])?\{([^}]*)\}/.exec(text.slice(0, bl.from));
      const pk = (text.slice(0, bl.from).match(/\\usepackage/g) || []).length;
      const label = `⚙ Preamble — ${cls ? escHtml(cls[1]) : 'document'}${pk ? ` · ${pk} package line${pk > 1 ? 's' : ''}` : ''} <span>click to edit</span>`;
      replace(0, bl.to, { widget: new HtmlWidget(label, 'cm-tex-preamble-chip', true, editHere), block: true });
    }
  }
  if (M.endDoc) {
    const el = doc.lineAt(M.endDoc.from);
    bodyTo = el.from;
    if (selTouches(el.from, doc.length) || touchesChange(el.from, doc.length)) eachLine(el.from, doc.length, (l) => lineClass(l.from, 'cm-tex-preamble'));
    else replace(el.from, doc.length, { block: true });
  }
  const inBody = (p) => p >= bodyFrom && p < bodyTo;

  // 2b. \iffalse … \fi / comment environments: shown as greyed-out source, nothing inside is rendered
  for (const [a, b, kind] of M.disabled) {
    if (!inBody(a)) continue;
    claimed.push([a, b]);
    decos.push(Decoration.mark({ class: 'cm-tex-off' }).range(a, b));
    const first = doc.lineAt(a);
    eachLine(a, Math.max(a, b - 1), (l) => lineClass(l.from, 'cm-tex-offline' + (l.from === first.from ? ' cm-tex-offfirst' : '') + (l.to >= b ? ' cm-tex-offlast' : '')));
    const lines = doc.lineAt(Math.max(a, b - 1)).number - first.number + 1;
    const tag = `Commented out${kind === 'iffalse' ? ' (\\iffalse … \\fi)' : ''} · not in the PDF${lines > 1 ? ` · ${lines} lines` : ''}`;
    decos.push(Decoration.widget({ widget: new HtmlWidget(escHtml(tag), 'cm-tex-offtag', true), block: true, side: -1 }).range(first.from));
  }

  // 3. title block
  for (const mt of M.maketitle) {
    if (!inBody(mt.from)) continue;
    const md = M.meta;
    const html =
      (md.title != null ? `<div class="cm-tex-title">${texInline(md.title)}</div>` : '') +
      (md.author != null ? `<div class="cm-tex-authors"><span class="cm-tex-author">${texInline(md.author)}</span></div>` : '') +
      `<div class="cm-tex-date">${md.date != null ? texInline(md.date) : escHtml(today())}</div>`;
    hideToken(mt.from, mt.to, new HtmlWidget(html, 'cm-tex-titleblock', true, editTitle));
  }

  // 4. sections
  const headingLines = new Set();
  for (const s of M.sections) {
    if (!inBody(s.from)) continue;
    lineClass(s.from, `cm-h cm-texh${Math.max(1, s.level)}`);
    headingLines.add(doc.lineAt(s.from).number);
    if (lineActive(s.from) || touchesChange(s.from, s.close + 1)) {
      decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(s.from, s.open + 1));
      continue;
    }
    replace(s.from, s.open + 1, s.number ? { widget: new HtmlWidget(s.number, 'cm-tex-secnum') } : {});
    replace(s.close, s.close + 1);
  }

  // 5. environments
  const listDepth = new Map(); // line number -> depth
  const envLines = new Set(); // lines that are not ordinary paragraphs
  for (const env of M.envs) {
    if (env.kind === 'document' || env.endFrom == null || !inBody(env.beginFrom)) continue;
    const bLine = doc.lineAt(env.beginFrom), eLine = doc.lineAt(env.endFrom);
    const innerFrom = bLine.to + 1, innerTo = eLine.from - 1;
    envLines.add(bLine.number);
    envLines.add(eLine.number);
    const inner = (fn) => eachLine(innerFrom, innerTo, fn);
    if (env.kind === 'list') {
      const title = env.base === 'thebibliography' ? new HtmlWidget('References', 'cm-tex-refs-title', true, editHere) : null;
      hideToken(env.beginFrom, env.beginTo, title);
      hideToken(env.endFrom, env.endTo);
      inner((l) => { listDepth.set(l.number, Math.max(listDepth.get(l.number) || 0, env.listDepth)); envLines.add(l.number); });
    } else if (env.kind === 'thm' || env.kind === 'proof') {
      const head = env.kind === 'proof'
        ? `<i>${env.opt != null ? texInline(env.opt) : 'Proof'}.</i> `
        : `<b>${escHtml(env.label)}${env.number ? ' ' + env.number : ''}</b>${env.opt != null ? ` (${texInline(env.opt)})` : ''}<b>.</b> `;
      const w = new HtmlWidget(head, 'cm-tex-thmhead');
      if (lineActive(env.beginFrom)) decos.push(Decoration.mark({ class: 'cm-tex-env' }).range(env.beginFrom, env.beginTo));
      else if (aloneOnLine(env.beginFrom, env.beginTo)) {
        if (replace(bLine.from, bLine.to, { block: true })) {
          let l = nextLine(bLine.from);
          while (l && l.from < eLine.from && !l.text.trim()) l = nextLine(l.from);
          if (l && l.from < eLine.from) decos.push(Decoration.widget({ widget: w, side: -1 }).range(l.from));
        }
      } else replace(env.beginFrom, env.beginTo, { widget: w });
      inner((l) => { lineClass(l.from, env.italic ? 'cm-tex-thm cm-tex-it' : 'cm-tex-thm'); envLines.add(l.number); });
      if (env.kind === 'proof' && !lineActive(env.endFrom)) {
        let l = doc.lineAt(Math.max(0, eLine.from - 1));
        while (l.from > bLine.to && !l.text.trim()) l = doc.lineAt(Math.max(0, l.from - 1));
        decos.push(Decoration.widget({ widget: new HtmlWidget('∎', 'cm-tex-qed'), side: 1 }).range(l.to));
      }
      hideToken(env.endFrom, env.endTo);
    } else if (env.kind === 'abstract') {
      hideToken(env.beginFrom, env.beginTo, new HtmlWidget('Abstract', 'cm-tex-abstract-title', true, editHere));
      hideToken(env.endFrom, env.endTo);
      inner((l) => { lineClass(l.from, 'cm-tex-abstract'); envLines.add(l.number); });
    } else if (SIMPLE_ENVS.has(env.kind) || env.kind === 'float') {
      hideToken(env.beginFrom, env.beginTo);
      hideToken(env.endFrom, env.endTo);
      inner((l) => { lineClass(l.from, env.kind === 'float' ? 'cm-tex-center' : `cm-tex-${env.kind}`); envLines.add(l.number); });
    } else {
      decos.push(Decoration.mark({ class: 'cm-tex-env' }).range(env.beginFrom, env.beginTo));
      decos.push(Decoration.mark({ class: 'cm-tex-env' }).range(env.endFrom, env.endTo));
    }
  }
  for (const [ln, d] of listDepth) lineClass(doc.line(ln).from, `cm-tex-li cm-tex-d${Math.min(d, 4)}`);

  // 6. list items
  for (const it of M.items) {
    if (!inBody(it.from)) continue;
    lineClass(it.from, it.kind === 'desc' ? 'cm-tex-descitem' : 'cm-tex-item');
    if (lineActive(it.from)) { decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(it.from, it.to)); continue; }
    const html = it.kind === 'desc' ? `<b>${texInline(it.marker)}</b>` : escHtml(it.marker);
    replace(it.from, it.to, { widget: new HtmlWidget(html, `cm-tex-marker cm-tex-m-${it.kind}`) });
  }

  // 7. captions, footnotes, labels
  for (const c of M.captions) {
    lineClass(c.from, 'cm-tex-caption');
    if (selTouches(c.from, c.close + 1)) continue;
    replace(c.from, c.open + 1, { widget: new HtmlWidget(`<b>${c.label}</b> `, 'cm-tex-caplabel') });
    replace(c.close, c.close + 1);
  }
  for (const f of M.footnotes) {
    decos.push(Decoration.mark({ class: 'cm-tex-fn' }).range(f.open + 1, f.close));
    if (selTouches(f.from, f.close + 1)) continue;
    replace(f.from, f.open + 1, { widget: new HtmlWidget(`<sup>${f.num}</sup>`, 'cm-tex-fnmark') });
    replace(f.close, f.close + 1);
  }
  for (const [a, b] of M.labelRanges) {
    if (selTouches(a, b)) { decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(a, b)); continue; }
    if (aloneOnLine(a, b) && !lineActive(a)) { const l = doc.lineAt(a); replace(l.from, l.to, { block: true }); }
    else replace(a, b);
  }

  // 8. comments
  for (const [a, b] of M.comments) {
    if (!inBody(a)) continue;
    decos.push(Decoration.mark({ class: 'cm-tex-comment' }).range(a, b));
    if (aloneOnLine(a, b)) lineClass(a, 'cm-tex-commentline');
  }

  // 9. inline commands, refs, cites, symbols
  const re = /\\([a-zA-Z]+)(\*?)/g;
  re.lastIndex = bodyFrom;
  let m;
  while ((m = re.exec(text)) && m.index < bodyTo) {
    const from = m.index, name = m[1];
    let cmdEnd = from + m[0].length;
    if (M.mask[from] || !free(from, cmdEnd)) continue;
    if (from > 0 && text[from - 1] === '\\' && text[from - 2] !== '\\') continue;
    const sty = TEX_STYLES[name];
    if (sty && text[cmdEnd] === '{') {
      const close = matchBrace(text, cmdEnd);
      if (close > cmdEnd) {
        decos.push(Decoration.mark({ class: sty }).range(cmdEnd + 1, close));
        if (!selTouches(from, close + 1) && replace(from, cmdEnd + 1)) replace(close, close + 1);
        else decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(from, cmdEnd));
        continue;
      }
    }
    const argEnd = (n) => {
      let e = cmdEnd;
      if (text[e] === '[') { const c = matchBracket(text, e); if (c > 0) e = c + 1; }
      for (let k = 0; k < n; k++) {
        if (text[e] !== '{') return -1;
        const c = matchBrace(text, e);
        if (c < 0) return -1;
        e = c + 1;
      }
      return e;
    };
    if (/^(cite|citep|citet|parencite|textcite)$/.test(name)) {
      const e = argEnd(1);
      if (e > 0) {
        const keys = text.slice(text.lastIndexOf('{', e - 1) + 1, e - 1).split(',').map((k) => k.trim()).filter(Boolean);
        const html = `[${keys.map((k) => escHtml(String(M.cites[k] || k))).join(', ')}]`;
        if (!selTouches(from, e)) replace(from, e, { widget: new HtmlWidget(html, 'cm-tex-cite') });
        else decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(from, e));
        re.lastIndex = e;
        continue;
      }
    }
    if (/^(ref|eqref|autoref|cref|Cref|pageref|nameref)$/.test(name)) {
      const e = argEnd(1);
      if (e > 0) {
        const key = text.slice(cmdEnd + 1, e - 1).trim();
        const L = M.labels[key];
        const num = L ? L.num : '??';
        let label = num;
        if (name === 'eqref') label = `(${num})`;
        else if (/^(autoref|cref|Cref)$/.test(name) && L) label = L.eq ? `(${num})` : `${L.kind} ${num}`;
        if (!selTouches(from, e)) replace(from, e, { widget: new HtmlWidget(escHtml(label), L ? 'cm-tex-ref' : 'cm-tex-ref cm-tex-bad') });
        else decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(from, e));
        re.lastIndex = e;
        continue;
      }
    }
    if (name === 'includegraphics') {
      let e = cmdEnd, opts = '';
      if (text[e] === '[') { const c = matchBracket(text, e); if (c > 0) { opts = text.slice(e + 1, c); e = c + 1; } }
      if (text[e] === '{') {
        const c = matchBrace(text, e);
        if (c > 0) {
          const file = text.slice(e + 1, c).trim();
          const wm = /width\s*=\s*([\d.]+)\s*\\(textwidth|linewidth|columnwidth)/.exec(opts);
          const width = wm ? `${Math.min(100, parseFloat(wm[1]) * 100)}%` : 'auto';
          if (!lineActive(from)) replace(from, c + 1, { widget: new ImageWidget(file, width) });
          re.lastIndex = c + 1;
          continue;
        }
      }
    }
    if (name in SYMBOLS && !selTouches(from, cmdEnd)) {
      let html = SYMBOLS[name];
      if (name === 'LaTeX') html = LATEX_HTML;
      else if (name === 'TeX') html = TEX_HTML;
      else if (name === 'today') html = escHtml(today());
      let e = cmdEnd;
      if (text.startsWith('{}', e)) e += 2;
      replace(from, e, { widget: new HtmlWidget(html, 'cm-tex-sym') });
      continue;
    }
    if (HIDE_CMDS.has(name)) {
      const e = ARG_COUNT[name] ? argEnd(ARG_COUNT[name]) : cmdEnd;
      if (e > 0 && !lineActive(from)) {
        const end = text[e] === ' ' ? e + 1 : e;
        if (aloneOnLine(from, e)) { const l = doc.lineAt(from); replace(l.from, l.to, { block: true }); }
        else replace(from, end);
        re.lastIndex = e;
        continue;
      }
    }
    if (/^(begin|end|item|bibitem|label|caption|footnote|maketitle|section|subsection|subsubsection|paragraph|chapter|part)$/.test(name)) continue;
    decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(from, cmdEnd));
  }

  // 10. typographic ligatures and forced line breaks
  const lig = /---|--|``|''|~|\\\\/g;
  lig.lastIndex = bodyFrom;
  while ((m = lig.exec(text)) && m.index < bodyTo) {
    const a = m.index, b = a + m[0].length;
    if (M.mask[a] || (selTouches(a, b) && m[0] !== '~') || (a > 0 && text[a - 1] === '\\')) continue;
    if (m[0] === '\\\\') { decos.push(Decoration.mark({ class: 'cm-tex-cmd' }).range(a, b)); continue; }
    const ch = { '---': '—', '--': '–', '``': '“', "''": '”', '~': '&nbsp;' }[m[0]];
    replace(a, b, { widget: new HtmlWidget(ch, 'cm-tex-sym') });
  }

  // 11. paragraphs: first-line indent like LaTeX, compact blank lines
  if (bodyFrom < bodyTo) {
    let prevBlank = true, prevSpecial = true;
    eachLine(bodyFrom, Math.max(bodyFrom, bodyTo - 1), (l) => {
      const t = l.text.trim();
      if (!t) {
        lineClass(l.from, 'cm-tex-blank');
        prevBlank = true;
        return;
      }
      const special = headingLines.has(l.number) || envLines.has(l.number) || /^(%|\\(begin|end|item|maketitle|label|\[)|\$\$)/.test(t) ||
        M.math.some((x) => x.block && x.bfrom <= l.from && x.bto >= l.to);
      if (!special && prevBlank && !prevSpecial) lineClass(l.from, 'cm-tex-indent');
      prevBlank = false;
      prevSpecial = special && !/^%/.test(t) ? headingLines.has(l.number) || /^\\(begin|maketitle)/.test(t) : false;
    });
  }

  for (const [from, set] of lineDeco) decos.push(Decoration.line({ class: [...set].join(' ') }).range(from));
  return Decoration.set(decos, true);
}

// ---------- user suggestions & instructions (CriticMarkup) ----------
// {++added++}  {--removed--}  are the user's suggested edits; {>>text<<} is an instruction for Claude.
const MARK_RE = /\{\+\+([\s\S]*?)\+\+\}|\{--([\s\S]*?)--\}|\{>>([\s\S]*?)<<\}/g;
// A note that was sent to Claude keeps this prefix inside the file: {>>(sent) text<<}
const SENT = '(sent) ';
function findMarks(text) {
  const out = [];
  const re = new RegExp(MARK_RE.source, 'g');
  let m;
  while ((m = re.exec(text))) {
    const type = m[1] != null ? 'ins' : m[2] != null ? 'del' : 'note';
    let content = m[1] ?? m[2] ?? m[3];
    const sent = type === 'note' && content.startsWith(SENT);
    if (sent) content = content.slice(SENT.length);
    const cFrom = m.index + 3 + (sent ? SENT.length : 0);
    out.push({ type, from: m.index, to: m.index + m[0].length, cFrom, cTo: m.index + m[0].length - 3, content, sent });
  }
  return out;
}
// The text with every suggestion accepted and instructions removed.
const stripMarkup = (s) => s.replace(new RegExp(MARK_RE.source, 'g'), (_, ins) => ins ?? '');

const setEditModeEffect = StateEffect.define();
const editModeField = StateField.define({
  create: () => 'edit',
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setEditModeEffect)) return e.value;
    return v;
  },
});
const setSentNotesEffect = StateEffect.define();
const sentNotesField = StateField.define({
  create: () => new Set(),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setSentNotesEffect)) return e.value;
    return v;
  },
});
const direct = Annotation.define();

// Turn typing into suggestions / instructions, depending on the edit mode, and keep the hidden
// {++ ++} {-- --} {>> <<} delimiters intact in every mode (including plain Edit).
let blockedFn = null;
const blocked = (why) => { if (blockedFn) setTimeout(() => blockedFn(why), 0); return []; };
const suggestFilter = EditorState.transactionFilter.of((tr) => {
  const mode = tr.startState.field(editModeField, false) || 'edit';
  if (!tr.docChanged || tr.annotation(direct) || tr.annotation(remote)) return tr;
  if (!(tr.isUserEvent('input') || tr.isUserEvent('delete'))) return tr;
  const text = tr.startState.doc.toString();
  if (mode === 'edit' && !/\{\+\+|\{--|\{>>/.test(text)) return tr; // nothing special in the file
  const changes = [];
  tr.changes.iterChanges((fromA, toA, _fb, _tb, ins) => changes.push({ fromA, toA, ins: ins.toString() }));
  if (changes.length !== 1) return mode === 'edit' ? tr : [];
  let { fromA, toA, ins } = changes[0];
  const marks = findMarks(text);
  const backward = tr.isUserEvent('delete.backward');
  const out = (from, to, insert, cursor) => [
    { changes: { from, to, insert }, selection: { anchor: cursor }, scrollIntoView: true, userEvent: backward ? 'delete.backward' : 'input' },
  ];
  const inDelim = (x, a, b) => a >= x.from && b <= x.to && !(a >= x.cFrom && b <= x.cTo);

  // Backspace / Delete that lands on a hidden delimiter acts on the visible character next to it.
  let moved = false;
  if (!ins && toA - fromA === 1) {
    const m = marks.find((x) => inDelim(x, fromA, toA));
    if (m) {
      const inClose = fromA >= m.cTo;
      const empty = m.cTo === m.cFrom;
      if (backward) {
        if (inClose) { if (empty) return out(m.from, m.to, '', m.from); fromA = m.cTo - 1; toA = m.cTo; }
        else { if (m.from === 0) return []; fromA = m.from - 1; toA = m.from; }
      } else if (!inClose) { if (empty) return out(m.from, m.to, '', m.from); fromA = m.cFrom; toA = m.cFrom + 1; }
      else { if (m.to >= text.length) return []; fromA = m.to; toA = m.to + 1; }
      moved = true;
      if (marks.some((x) => inDelim(x, fromA, toA))) return [];
    }
  }
  const plain = () => (moved ? out(fromA, toA, ins, backward ? fromA : fromA + ins.length) : tr);
  const inContent = (m) => fromA >= m.cFrom && toA <= m.cTo;
  const plainInside = (m) => {
    // Editing text inside a mark is a normal edit; the mark disappears when it becomes empty.
    if (!ins && toA - fromA === m.cTo - m.cFrom) return out(m.from, m.to, '', m.from);
    return plain();
  };

  if (mode === 'edit') {
    const m = marks.find((x) => inContent(x));
    if (m) return plainInside(m);
    // A change that would cut a mark in half takes the whole mark, so no broken {>> or ++} is left behind.
    let F = fromA, T = toA;
    for (const x of marks) {
      if (!(F < x.to && T > x.from)) continue;
      if (F > x.from && F < x.to) F = x.from;
      if (T > x.from && T < x.to) T = x.to;
    }
    if (F !== fromA || T !== toA) return out(F, T, ins, F + ins.length);
    return plain();
  }

  if (mode === 'instruct') {
    const note = marks.find((m) => m.type === 'note' && fromA >= m.from && toA <= m.to);
    if (note) {
      if (inContent(note)) return plainInside(note);
      if (fromA === toA) { const p = fromA <= note.cFrom ? note.cFrom : note.cTo; return out(p, p, ins, p + ins.length); }
      return [];
    }
    if (!ins) return blocked('instruct'); // instruction mode never deletes document text
    const inside = marks.find((m) => fromA > m.from && fromA < m.to);
    const at = inside ? inside.to : fromA;
    const prev = marks.find((m) => m.type === 'note' && m.to === at);
    if (prev) return out(prev.cTo, prev.cTo, ins, prev.cTo + ins.length);
    return out(at, at, `{>>${ins}<<}`, at + 3 + ins.length);
  }

  // suggest mode
  const own = marks.find((m) => m.type === 'ins' && fromA >= m.from && toA <= m.to);
  if (own) {
    if (inContent(own)) return plainInside(own);
    if (fromA === toA) { const p = fromA <= own.cFrom ? own.cFrom : own.cTo; return out(p, p, ins, p + ins.length); }
  }
  if (fromA === toA) {
    const inside = marks.find((m) => fromA > m.from && fromA < m.to);
    const at = inside ? inside.to : fromA;
    const prev = marks.find((m) => m.type === 'ins' && m.to === at);
    if (prev) return out(prev.cTo, prev.cTo, ins, prev.cTo + ins.length);
    return out(at, at, `{++${ins}++}`, at + 3 + ins.length);
  }
  // A deletion of document text: keep it, marked as removed.
  let F = fromA, T = toA;
  const hit = marks.find((m) => m.type === 'del' && F >= m.cFrom && T <= m.cTo);
  if (hit && toA - fromA === 1 && !ins) {
    // Backspace inside an existing removal: continue before it.
    if (backward) { if (hit.from === 0) return []; F = hit.from - 1; T = hit.from; }
    else { if (hit.to >= text.length) return []; F = hit.to; T = hit.to + 1; }
  }
  if (marks.some((m) => F < m.to && T > m.from)) return blocked('overlap');
  let content = text.slice(F, T);
  const left = marks.find((m) => m.type === 'del' && m.to === F);
  const right = marks.find((m) => m.type === 'del' && m.from === T);
  if (left) { F = left.from; content = left.content + content; }
  if (right) { T = right.to; content = content + right.content; }
  const S = `{--${content}--}` + (ins ? `{++${ins}++}` : '');
  const cursor = ins ? F + S.length - 3 : backward ? F : F + S.length;
  return out(F, T, S, cursor);
});

class SugCtl extends WidgetType {
  constructor(type) { super(); this.type = type; }
  eq(o) { return o.type === this.type; }
  toDOM(view) {
    const s = document.createElement('span');
    s.className = 'cm-sugctl';
    const buttons = this.type === 'note'
      ? [['reject', '✕', 'Delete this instruction']]
      : [['accept', '✓', 'Accept this suggestion'], ['reject', '✕', 'Reject this suggestion']];
    if (this.type === 'note') s.classList.add('cm-notectl');
    for (const [act, label, title] of buttons) {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.dataset.act = act;
      b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener('click', () => {
        let pos;
        try { pos = view.posAtDOM(s); } catch { return; }
        const m = findMarks(view.state.doc.toString()).find((x) => x.to === pos && (x.type === 'note') === (this.type === 'note'));
        if (!m) return;
        const keep = m.type !== 'note' && (m.type === 'ins') === (act === 'accept') ? m.content : '';
        view.dispatch({ changes: { from: m.from, to: m.to, insert: keep }, annotations: direct.of(true) });
      });
      s.appendChild(b);
    }
    return s;
  }
  ignoreEvent() { return true; }
}

// Decorations for suggestions and instructions. `replace(a, b, spec)` adds a replace decoration (may refuse).
function markupDecos(state, ctx, decos, math, replace) {
  const text = state.doc.toString();
  for (const m of findMarks(text)) {
    if (math.some((x) => m.from < x.to && m.to > x.from)) continue;
    if (ctx.touchesChange(m.from, m.to)) continue;
    const isSent = m.type === 'note' && m.sent;
    const open = m.type === 'note' ? { widget: new HtmlWidget(isSent ? '➤ sent' : '➤', 'cm-note-tag') } : {};
    if (!replace(m.from, m.cFrom, open)) continue;
    replace(m.cTo, m.to, {});
    if (m.cTo > m.cFrom)
      decos.push(Decoration.mark({ class: m.type === 'ins' ? 'cm-sug-ins' : m.type === 'del' ? 'cm-sug-del' : isSent ? 'cm-note cm-note-sent' : 'cm-note' }).range(m.cFrom, m.cTo));
  }
}

function buildPreview(state) {
  return state.field(modeField) === 'tex' ? buildTexPreview(state) : buildMdPreview(state);
}
const previewField = StateField.define({
  create: buildPreview,
  update(v, tr) {
    if (
      tr.docChanged || tr.selection || tr.reconfigured ||
      tr.effects.some((e) => e.is(setReviewEffect) || e.is(setModeEffect) || e.is(setSentNotesEffect)) ||
      syntaxTree(tr.startState) !== syntaxTree(tr.state) ||
      editing(tr.startState) !== editing(tr.state)
    )
      return buildPreview(tr.state);
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Enter / Escape inside an equation: leave it (it renders again). Shift+Enter: newline inside it.
function leaveMath(view) {
  const r = view.state.selection.main;
  if (!r.empty) return false;
  const m = findMath(view.state).find((x) => r.head > x.from && r.head < x.to);
  if (!m) return false;
  if (m.block) {
    if (m.bto < view.state.doc.length) view.dispatch({ selection: { anchor: m.bto + 1 }, scrollIntoView: true });
    else view.dispatch({ changes: { from: m.bto, insert: '\n' }, selection: { anchor: m.bto + 1 }, scrollIntoView: true });
  } else view.dispatch({ selection: { anchor: m.to }, scrollIntoView: true });
  return true;
}
const mathKeys = Prec.highest(
  keymap.of([
    { key: 'Enter', run: leaveMath },
    { key: 'Escape', run: leaveMath },
    {
      key: 'Shift-Enter',
      run(view) {
        const h = view.state.selection.main.head;
        if (!findMath(view.state).some((x) => h > x.from && h < x.to)) return false;
        view.dispatch(view.state.replaceSelection('\n'));
        return true;
      },
    },
    {
      key: 'ArrowLeft',
      run(view) {
        const r = view.state.selection.main;
        if (!r.empty) return false;
        const m = findMath(view.state).find((x) => r.head === x.to && !x.block);
        if (!m) return false;
        view.dispatch({ selection: { anchor: m.to - m.close } });
        return true;
      },
    },
    {
      key: 'ArrowRight',
      run(view) {
        const r = view.state.selection.main;
        if (!r.empty) return false;
        const m = findMath(view.state).find((x) => r.head === x.from && !x.block);
        if (!m) return false;
        view.dispatch({ selection: { anchor: m.from + m.open } });
        return true;
      },
    },
  ])
);

const highlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.75em', fontWeight: '700' },
  { tag: t.heading2, fontSize: '1.4em', fontWeight: '700' },
  { tag: t.heading3, fontSize: '1.2em', fontWeight: '700' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: 'var(--accent)' },
  { tag: t.url, color: 'var(--muted)' },
  { tag: t.monospace, fontFamily: 'var(--mono)', fontSize: '0.88em' },
  { tag: t.processingInstruction, color: 'var(--muted)' },
  { tag: t.contentSeparator, color: 'var(--muted)' },
]);

const mdLanguage = [markdown({ base: markdownLanguage, extensions: [MathExt] }), syntaxHighlighting(highlight)];

function create(parent, { onChange, onSelection, onResolve, onSendNote, assetUrl, onBlocked, baselineLabel, hunkInfo } = {}) {
  assetUrlFn = assetUrl || null;
  blockedFn = onBlocked || null;
  const previewConf = new Compartment();
  const roConf = new Compartment();
  const langConf = new Compartment();
  const livePreview = [previewField, mathKeys];
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: '',
      extensions: [
        modeField,
        modeClass,
        focusField,
        focusTracker,
        editModeField,
        sentNotesField,
        suggestFilter,
        history(),
        drawSelection(),
        EditorView.lineWrapping,
        langConf.of(mdLanguage),
        baselineField,
        reviewField,
        placeFocusField,
        annotationsField,
        previewConf.of(livePreview),
        roConf.of([]),
        search({ top: true }),
        highlightSelectionMatches({ minSelectionLength: 3 }),
        keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) hideTip();
          if (u.docChanged && !u.transactions.some((tr) => tr.annotation(remote)) && onChange) onChange(u.changes);
          if (u.selectionSet && onSelection) onSelection();
        }),
      ],
    }),
  });

  // ---- hover a change -> a small floating bar to accept / reject it ----
  const tip = document.createElement('div');
  tip.className = 'cm-hovertip';
  tip.hidden = true;
  document.body.appendChild(tip);
  let tipTarget = null, hideT = null, swapT = null;
  const clearHover = () => view.dom.querySelectorAll('.cm-hovered, .cm-hovered-here').forEach((x) => x.classList.remove('cm-hovered', 'cm-hovered-here'));
  const hideTip = () => { clearTimeout(hideT); clearTimeout(swapT); tip.hidden = true; tipTarget = null; clearHover(); };
  const scheduleHide = () => { clearTimeout(hideT); hideT = setTimeout(hideTip, 350); };
  const BTN = {
    hunk: '<span class="lbl">Claude</span><button data-act="accept" class="ok">✓ Accept</button><button data-act="reject" class="no">✕ Reject</button>',
    ins: '<span class="lbl">Your suggestion</span><button data-act="accept" class="ok sug">✓ Accept</button><button data-act="reject" class="no sug">✕ Reject</button>',
    del: '<span class="lbl">Your suggestion</span><button data-act="accept" class="ok sug">✓ Remove</button><button data-act="reject" class="no sug">✕ Keep</button>',
    note: '<span class="lbl">Instruction</span><button data-act="send" class="send">➤ Send to Claude</button><button data-act="reject" class="no">✕ Delete</button>',
    noteSent: '<span class="lbl">Instruction · sent</span><button data-act="reject" class="no">✕ Delete</button>',
  };
  view.dom.addEventListener('mouseover', (e) => {
    // Claude's changes and the user's suggestions / instructions take precedence over baseline changes.
    let el = e.target.closest && e.target.closest('[data-h], .cm-sug-ins, .cm-sug-del, .cm-note, .cm-note-tag');
    if (!el || !view.dom.contains(el)) el = e.target.closest && e.target.closest('[data-b]');
    if (!el || !view.dom.contains(el)) return scheduleHide();
    clearTimeout(hideT);
    let target;
    if (el.dataset.h != null) target = { kind: 'hunk', idx: +el.dataset.h };
    else if (el.dataset.b != null) target = { kind: 'base', idx: +el.dataset.b };
    else {
      let pos;
      try { pos = view.posAtDOM(el); } catch { return; }
      const m = findMarks(view.state.doc.toString()).find((x) => pos >= x.from && pos <= x.to);
      if (!m) return;
      target = { kind: m.type === 'note' && (m.sent || !m.content.trim()) ? 'noteSent' : m.type, from: m.from };
    }
    clearTimeout(swapT);
    if (tipTarget && tipTarget.kind === target.kind && tipTarget.idx === target.idx && tipTarget.from === target.from) return;
    // A bar is already showing: only move it after the mouse rests on the other change, so the user can
    // travel to the bar across other changes without it jumping away.
    const x = e.clientX;
    if (tipTarget) swapT = setTimeout(() => showTip(el, target, x), 320);
    else showTip(el, target, x);
  });
  function showTip(el, target, x) {
    if (!el.isConnected) return;
    clearHover();
    tipTarget = target;
    const info = target.kind === 'hunk' && hunkInfo ? hunkInfo(target.idx) : null;
    if (target.kind === 'hunk') for (const i of info ? info.ids : [target.idx]) view.dom.querySelectorAll(`[data-h="${i}"]`).forEach((x) => x.classList.add(info && info.n > 1 && i === target.idx ? 'cm-hovered-here' : 'cm-hovered'));
    else if (target.kind === 'base') view.dom.querySelectorAll(`[data-b="${target.idx}"]`).forEach((x) => x.classList.add('cm-bl-hovered'));
    else el.classList.add('cm-hovered');
    tip.innerHTML = target.kind === 'base' ? baseTipHTML(target.idx) : target.kind === 'hunk' ? hunkTipHTML(info) : BTN[target.kind];
    tip.classList.toggle('base', target.kind === 'base');
    tip.hidden = false;
    const r = el.getClientRects()[0] || el.getBoundingClientRect();
    const top = r.top - tip.offsetHeight - 6;
    tip.style.top = `${top < 6 ? r.bottom + 6 : top}px`;
    tip.style.left = `${Math.max(6, Math.min(x - tip.offsetWidth / 2, innerWidth - tip.offsetWidth - 6))}px`;
  }
  // One of Claude's changes; when it is part of a logical change made in several places, say so (accept /
  // reject then apply to all of them).
  function hunkTipHTML(info) {
    if (!info || (!info.label && info.n < 2)) return BTN.hunk;
    const lbl = info.label ? `<span class="lbl group" title="${escHtml(info.label)}">${escHtml(info.label)}</span>` : '<span class="lbl">Claude</span>';
    const parts = info.n > 1 ? `<span class="parts">place ${info.place} of ${info.n}</span>` : '';
    if (info.n < 2) return `${lbl}<button data-act="accept" class="ok">✓ Accept</button><button data-act="reject" class="no">✕ Reject</button>`;
    // several places: the whole change, or only this place
    return `${lbl}${parts}<button data-act="accept" class="ok" title="Accept the change in all ${info.n} places">✓ All</button><button data-act="reject" class="no" title="Reject the change in all ${info.n} places">✕ All</button><span class="sep"></span><button data-act="accept-one" class="ok one" title="Accept only place ${info.place} (outlined in solid, badge ${info.place}/${info.n})">✓ Only ${info.place}/${info.n}</button><button data-act="reject-one" class="no one" title="Reject only place ${info.place} (outlined in solid, badge ${info.place}/${info.n})">✕ Only ${info.place}/${info.n}</button>`;
  }
  function baseTipHTML(idx) {
    const v = view.state.field(baselineField, false);
    const it = v && v.items.find((x) => x.idx === idx);
    const lbl = escHtml((baselineLabel && baselineLabel()) || 'baseline');
    if (!it) return `<span class="lbl">Changed since ${lbl}</span>`;
    const kind = it.del && it.to > it.from ? 'Rewritten' : it.del ? 'Removed' : 'Added';
    const was = it.del.trim() ? `<span class="was" title="${escHtml(it.del)}">was: “${escHtml(it.del.length > 70 ? it.del.slice(0, 70) + '…' : it.del)}”</span>` : '';
    return `<span class="lbl">${kind} since ${lbl}</span>${kind !== 'Removed' ? was : ''}<button data-act="revert" class="revert" title="Put the baseline's text back here">↶ Revert to baseline</button>`;
  }
  view.dom.addEventListener('mouseleave', scheduleHide);
  view.scrollDOM.addEventListener('scroll', hideTip);
  tip.addEventListener('mouseenter', () => { clearTimeout(hideT); clearTimeout(swapT); });
  tip.addEventListener('mouseleave', scheduleHide);
  tip.addEventListener('mousedown', (e) => e.preventDefault());
  tip.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !tipTarget) return;
    const t = tipTarget, accept = b.dataset.act === 'accept' || b.dataset.act === 'accept-one';
    hideTip();
    if (t.kind === 'hunk') { if (onResolve) onResolve(t.idx, accept, /-one$/.test(b.dataset.act)); return; }
    if (t.kind === 'base') { api.revertBaseline(t.idx); return; }
    const m = findMarks(view.state.doc.toString()).find((x) => x.from === t.from);
    if (!m) return;
    if (b.dataset.act === 'send') { if (onSendNote) onSendNote(m.from); return; }
    const keep = m.type !== 'note' && (m.type === 'ins') === accept ? m.content : '';
    view.dispatch({ changes: { from: m.from, to: m.to, insert: keep }, annotations: direct.of(true) });
  });

  let orderOf = new Map(); // hunk index -> its order among the hunks (see setReview)
  const api = {
    view,
    // Section headings for the outline: [{ level, html, pos }]
    getOutline() {
      const st = view.state, doc = st.doc, out = [];
      if (st.field(modeField) === 'tex') {
        const M = texModel(st);
        for (const x of M.sections) {
          const title = doc.sliceString(x.open + 1, x.close);
          out.push({ level: Math.max(1, x.level), pos: x.from, html: (x.number ? `<span class="ol-num">${x.number}</span> ` : '') + texInline(stripMarkup(title)) });
        }
        return out;
      }
      getTree(st).iterate({
        enter(n) {
          const m = /^(ATXHeading|SetextHeading)(\d)$/.exec(n.name);
          if (!m) return;
          let t = doc.sliceString(n.from, n.to);
          t = m[1] === 'ATXHeading' ? t.replace(/^\s*#+\s*/, '').replace(/\s+#+\s*$/, '') : t.split('\n')[0];
          t = stripMarkup(t).replace(/(\*\*|__|\*|_|`)/g, '');
          out.push({ level: +m[2], pos: n.from, html: texInline(t) });
          return false;
        },
      });
      return out;
    },
    // Position at the top of the visible area (to highlight the current section).
    topPos() {
      const b = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 40);
      return b ? b.from : 0;
    },
    goTo(pos) {
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 24 }) });
    },
    onScroll(fn) { view.scrollDOM.addEventListener('scroll', fn, { passive: true }); },
    // Open the accept / reject bar on one of Claude's changes (used to step through them one by one).
    showChangeBar(idx) {
      const el = view.dom.querySelector(`[data-h="${idx}"]`);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      tipTarget = null;
      showTip(el, { kind: 'hunk', idx }, r.left + Math.min(r.width / 2, 80));
      return true;
    },
    getDoc: () => view.state.doc.toString(),
    // 'md' or 'tex'
    setMode(mode) {
      if (view.state.field(modeField) === mode) return;
      view.dispatch({
        effects: [setModeEffect.of(mode), langConf.reconfigure(mode === 'tex' ? [] : mdLanguage)],
      });
    },
    setDoc(text) {
      const cur = view.state.doc.toString();
      if (cur === text) return;
      let a = 0;
      while (a < cur.length && a < text.length && cur[a] === text[a]) a++;
      let b = 0;
      while (b < cur.length - a && b < text.length - a && cur[cur.length - 1 - b] === text[text.length - 1 - b]) b++;
      // Apply the difference as small separate changes, so the cursor (and scroll position) of someone typing
      // stays where it is even when the new text differs both before and after it.
      let changes = { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) };
      const D = globalThis.MDDiff;
      if (D) {
        changes = [];
        let pos = a;
        for (const s of D.buildSegments(cur.slice(a, cur.length - b), text.slice(a, text.length - b))) {
          if (s.eq != null) { pos += s.eq.length; continue; }
          changes.push({ from: pos, to: pos + s.del.length, insert: s.ins });
          pos += s.del.length;
        }
      }
      view.dispatch({ changes, annotations: remote.of(true) });
    },
    // Put the cursor at the start of the body (after \begin{document} in LaTeX files).
    resetCursor() {
      let pos = 0;
      if (view.state.field(modeField) === 'tex') {
        const t = view.state.doc.toString();
        const i = t.indexOf('\\end{document}');
        if (i > 0) pos = Math.max(0, view.state.doc.lineAt(i).from - 1);
      }
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(0, { y: 'start' }) });
    },
    setReadOnly(ro) {
      view.dispatch({ effects: roConf.reconfigure(ro ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
    },
    // 'edit' | 'suggest' | 'instruct'
    setEditMode(mode) {
      view.dispatch({ effects: setEditModeEffect.of(mode) });
      view.dom.dataset.editMode = mode;
    },
    getMarks: () => findMarks(view.state.doc.toString()),
    // Search bar (⌘F): opens with the selected text, or closes it.
    toggleSearch() {
      if (searchPanelOpen(view.state)) closeSearchPanel(view);
      else openSearchPanel(view);
    },
    openSearch() { openSearchPanel(view); },
    // Suggestions / instructions touched by a range (or containing the cursor when the range is empty).
    marksAt(from, to) {
      return findMarks(view.state.doc.toString()).filter((m) => (from < to ? m.from < to && m.to > from : from >= m.cFrom && from <= m.cTo));
    },
    // Turn the range into plain text ('text'), a suggested addition ('ins'), a suggested removal ('del') or an
    // instruction ('note'). Marks the range touches are converted as a whole.
    convertRange(from, to, target) {
      const text = view.state.doc.toString();
      let F = from, T = to;
      for (const m of this.marksAt(from, to)) { F = Math.min(F, m.from); T = Math.max(T, m.to); }
      if (F >= T) return false;
      const plain = text.slice(F, T).replace(new RegExp(MARK_RE.source, 'g'), (_, a, b, c) => a ?? b ?? (c.startsWith(SENT) ? c.slice(SENT.length) : c));
      if (!plain) return false;
      const out = target === 'ins' ? `{++${plain}++}` : target === 'del' ? `{--${plain}--}` : target === 'note' ? `{>>${plain}<<}` : plain;
      if (out === text.slice(F, T)) return false;
      view.dispatch({ changes: { from: F, to: T, insert: out }, selection: { anchor: F + out.length }, annotations: direct.of(true), scrollIntoView: true });
      return true;
    },
    insertBox(color) {
      const st = view.state, doc = st.doc, r = st.selection.main;
      const l1 = doc.lineAt(r.from), l2 = doc.lineAt(r.to);
      const blank = (n) => n < 1 || n > doc.lines || doc.line(n).text.trim() === '';
      if (r.empty) {
        const here = l1.text.trim() === '';
        const at = here ? l1.from : l1.to;
        const pre = here ? (blank(l1.number - 1) ? '' : '\n') : '\n\n';
        const ins = `${pre}::: ${color}\n\n:::` + (here && !blank(l1.number + 1) ? '\n' : '');
        const cursor = at + pre.length + `::: ${color}\n`.length;
        view.dispatch({ changes: { from: at, to: here ? l1.to : at, insert: ins }, selection: { anchor: cursor }, annotations: direct.of(true), scrollIntoView: true });
      } else {
        const open = (blank(l1.number - 1) ? '' : '\n') + `::: ${color}\n`;
        const close = '\n:::' + (blank(l2.number + 1) ? '' : '\n');
        view.dispatch({
          changes: [{ from: l1.from, insert: open }, { from: l2.to, insert: close }],
          selection: { anchor: l1.from + open.length - 1 }, // end of the "::: color" line: type a title
          annotations: direct.of(true), scrollIntoView: true,
        });
      }
      view.focus();
    },
    // Prefix every unsent instruction with "(sent) " (stored in the file, hidden in the editor).
    // `only`: positions (from) of the notes to mark; all unsent notes when omitted.
    markNotesSent(only) {
      const marks = findMarks(view.state.doc.toString()).filter((m) => m.type === 'note' && !m.sent && m.content.trim() && (!only || only.includes(m.from)));
      if (marks.length) view.dispatch({ changes: marks.map((m) => ({ from: m.cFrom, insert: SENT })), annotations: direct.of(true) });
      return marks.length;
    },
    // Accept or reject all of the user's suggestions at once (instructions are left alone).
    resolveSuggestions(accept) {
      const cur = view.state.doc.toString();
      const next = cur.replace(new RegExp(MARK_RE.source, 'g'), (m, ins, del, note) => (note != null ? m : accept ? ins ?? '' : del ?? ''));
      if (next !== cur) view.dispatch({ changes: { from: 0, to: cur.length, insert: next }, annotations: direct.of(true) });
    },
    setRaw(raw) {
      view.dispatch({ effects: previewConf.reconfigure(raw ? [] : livePreview) });
    },
    // segments from MDDiff.buildSegments(base, current); the doc must already equal `current`.
    setReview(segments) {
      if (!segments) {
        if (view.state.field(reviewField)) view.dispatch({ effects: setReviewEffect.of(null) });
        return [];
      }
      const d = [], ranges = [], positions = [];
      orderOf = new Map();
      let pos = 0;
      segments.forEach((s, i) => {
        if (s.eq != null) { pos += s.eq.length; return; }
        orderOf.set(i, positions.length);
        positions.push({ idx: i, pos });
        if (s.del) d.push(Decoration.widget({ widget: new DelWidget(s.del, i), side: -1 }).range(pos));
        if (s.ins && /^\s+$/.test(s.ins)) d.push(Decoration.widget({ widget: new DelWidget(s.ins, i, 'cm-ins cm-ins-ws'), side: -1 }).range(pos));
        if (s.ins) d.push(Decoration.mark({ class: 'cm-ins', attributes: { 'data-h': String(i) } }).range(pos, pos + s.ins.length));
        ranges.push([pos, pos + s.ins.length]);
        pos += s.ins.length;
      });
      view.dispatch({ effects: setReviewEffect.of({ deco: Decoration.set(d, true), ranges }) });
      return positions;
    },
    // Outline the places of the change being reviewed (hunk indices `ids`, `cur` the one shown); null clears.
    setFocus(ids, cur) {
      if (!ids || !view.state.field(reviewField)) return view.dispatch({ effects: setPlaceFocusEffect.of(null) });
      const orders = ids.map((i) => orderOf.get(i)).filter((o) => o != null);
      view.dispatch({ effects: setPlaceFocusEffect.of({ orders, cur: orderOf.get(cur) }) });
    },
    // Changes relative to the baseline, in the coordinates of the current document:
    // [{ idx, from, to, del }] — [from, to) is text that is new since the baseline, `del` the baseline text it
    // replaced (or that was removed at `from`). null clears the layer.
    setBaseline(items) {
      if (!items) {
        if (view.state.field(baselineField)) view.dispatch({ effects: setBaselineEffect.of(null) });
        return;
      }
      const doc = view.state.doc, len = doc.length, d = [], lines = new Set();
      items = items.filter((it) => it.from <= len && it.to <= len);
      for (const it of items) {
        if (it.to > it.from) {
          // whitespace-only additions (e.g. a new paragraph break) get only the margin bar
          if (/\S/.test(doc.sliceString(it.from, it.to)))
            d.push(Decoration.mark({ class: 'cm-bl-ins', attributes: { 'data-b': String(it.idx) } }).range(it.from, it.to));
        }
        const block = it.to === it.from && /\n/.test(it.del) && /\S/.test(it.del) && doc.lineAt(it.from).from === it.from;
        if (block) { d.push(Decoration.widget({ widget: new BlDelWidget(it.del, it.idx, true), block: true, side: -1 }).range(it.from)); continue; }
        if (it.del) d.push(Decoration.widget({ widget: new BlDelWidget(it.del, it.idx), side: -1 }).range(it.from));
        const a = doc.lineAt(it.from).number, b = doc.lineAt(Math.max(it.from, it.to - (it.to > it.from ? 1 : 0))).number;
        for (let n = a; n <= b; n++) lines.add(doc.line(n).from);
      }
      for (const from of lines) d.push(Decoration.line({ class: 'cm-bl-line' }).range(from));
      view.dispatch({ effects: setBaselineEffect.of({ deco: Decoration.set(d, true), items }) });
    },
    baselineItems() {
      const v = view.state.field(baselineField, false);
      return v ? v.items : [];
    },
    // Put the baseline's text back in place of change `idx` (an edit of the user's own).
    revertBaseline(idx) {
      const it = this.baselineItems().find((x) => x.idx === idx);
      if (!it) return false;
      view.dispatch({ changes: { from: it.from, to: it.to, insert: it.del }, selection: { anchor: it.from + it.del.length }, annotations: direct.of(true) });
      return true;
    },
    showBaselineBar(idx) {
      const el = view.dom.querySelector(`[data-b="${idx}"]`);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      tipTarget = null;
      showTip(el, { kind: 'base', idx }, r.left + Math.min(r.width / 2, 80));
      return true;
    },
    setAnnotations(list) {
      view.dispatch({ effects: setAnnotationsEffect.of(list) });
    },
    getSelection() {
      const r = view.state.selection.main;
      return { from: r.from, to: r.to };
    },
    select(from, to = from) {
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
    },
    scrollTo(pos) {
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    },
    coordsAt: (pos) => view.coordsAtPos(pos),
    focus: () => view.focus(),
  };
  return api;
}

window.MDEditor = { create };
