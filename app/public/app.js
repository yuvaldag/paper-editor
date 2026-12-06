'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const enc = encodeURIComponent;

const S = {
  projects: [], project: null, files: [], file: null,
  doc: null,            // {current, base, hash, baseHash} as last loaded/saved
  requests: [], watch: { state: 'off' },
  raw: localStorage.getItem('mds-raw') === '1',
  dirty: false, saving: false, saveAgain: false, saveT: null,
  reviewing: false, segments: null, hunks: [], units: [], focusUnit: null, unitPlace: 0,
  sel: null, hotReq: null, lastReqJSON: '', replyTo: null,
  editMode: localStorage.getItem('mds-editmode') || 'edit', sentKey: '',
  showBaseline: localStorage.getItem('mds-baseline') !== '0', blFocus: -1,
  pdfVariant: 'clean', // 'clean' (default) or 'diff': the PDF with the changes since the baseline marked
  viewBaseline: false, // showing the baseline text itself (read-only) instead of the current text
  paperDark: localStorage.getItem('mds-paper') !== 'light', // LaTeX page color; dark unless switched
  pdfOpen: ['1', 'only'].includes(localStorage.getItem('mds-pdf')), pdfOnly: localStorage.getItem('mds-pdf') === 'only', compiling: false, compileAgain: false, compileT: null, lastCompile: null,
};
const isTex = () => !!S.file && S.file.endsWith('.tex');

const ed = MDEditor.create($('#editorHost'), {
  onChange: onUserEdit,
  onResolve: (idx, accept, one) => resolveHunk(idx, accept, { one }),
  // the logical change a hunk belongs to: all its hunks, its label, and which place this is
  hunkInfo: (idx) => {
    const u = S.unitOf && S.unitOf.get(idx);
    return u ? { ids: u.idxs, label: u.label, place: u.idxs.indexOf(idx) + 1, n: u.idxs.length } : null;
  },
  onSendNote: (from) => sendNotes(from),
  baselineLabel: () => (S.doc && S.doc.baseline ? S.doc.baseline.label : 'baseline'),
  assetUrl: (f) => (S.project ? `${P()}/asset/${f.split('/').map(enc).join('/')}` : null),
  onBlocked: (why) => {
    const b = $('#modeBanner');
    b.classList.remove('flash');
    void b.offsetWidth;
    b.classList.add('flash');
    toast(why === 'instruct'
      ? 'Instruct mode only adds notes for Claude — switch to Edit to change or delete your text.'
      : 'That change would cut through a suggestion — accept or reject it first, or switch to Edit.', 5000);
  },
});

// ---------------- api ----------------
async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  checkVersion(r.headers.get('X-App-Version'));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.error || r.statusText);
    e.status = r.status;
    e.data = j;
    throw e;
  }
  return j;
}
const P = () => `/api/p/${enc(S.project)}`;

// The app itself was updated on disk: offer a reload (after saving) instead of silently running old code.
const LOADED_VERSION = (document.querySelector('meta[name=app-version]') || {}).content || null;
let updateShown = false;
function checkVersion(v) {
  if (!v || !LOADED_VERSION || v === LOADED_VERSION || updateShown) return;
  updateShown = true;
  const bar = document.createElement('div');
  bar.id = 'updateBar';
  bar.innerHTML = '<span>Paper Editor was updated.</span><button class="primary">Reload</button>';
  bar.querySelector('button').onclick = async () => { await flushSave(); location.reload(); };
  document.body.appendChild(bar);
}
const F = () => `${P()}/file/${enc(S.file)}`;

let toastT;
// `action`: optional { label, fn } shown as a button in the toast.
function toast(msg, ms = 3500, action) {
  const t = $('#toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onmousedown = (e) => e.preventDefault(); // keep the cursor where it is
    b.onclick = () => { t.hidden = true; action.fn(); };
    t.append(' ', b);
  }
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.hidden = true), ms);
}

// ---------------- routing ----------------
function setHash() {
  const h = S.project ? `#/${enc(S.project)}${S.file ? '/' + enc(S.file) : ''}` : '#/';
  if (location.hash !== h) history.replaceState(null, '', h);
}
function readHash() {
  const [p, f] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  return { p: p || null, f: f || null };
}

async function openProject(p, f = null) {
  await flushSave();
  Object.assign(S, { project: p, file: f, doc: null, requests: [], lastReqJSON: '', replyTo: null, git: null, viewBaseline: false });
  api('GET', `/api/p/${enc(p)}/git`).then((g) => { if (S.project === p) { S.git = g; renderGit(); renderMerge(); } }).catch(() => {});
  setHash();
  renderProjects();
  await refreshState();
}
async function openFile(f, { compileNow = true } = {}) {
  await flushSave();
  if (S.draft && S.draft.file !== f) hideCommentUI();
  S.file = f;
  S.doc = null;
  S.viewBaseline = false;
  S.lastCompile = null;
  S.pdfShown = null;
  setHash();
  renderFiles();
  await loadFile();
  renderTexControls();
  if (isTex() && S.pdfOpen && compileNow) compile();
  S.lastReqJSON = '';
  renderRequests();
}

// ---------------- polling ----------------
async function poll() {
  try {
    S.projects = await api('GET', '/api/projects');
    $('#conn').textContent = '';
    renderProjects();
    if (S.project) await refreshState();
  } catch (e) {
    $('#conn').textContent = 'Server not reachable — run: node app/server.js';
  }
  setTimeout(poll, 1500);
}

async function refreshState() {
  if (!S.project) return renderEmpty();
  let st;
  try {
    st = await api('GET', `${P()}/state`);
  } catch (e) {
    if (e.status === 404) { S.project = null; S.file = null; setHash(); return renderEmpty(); }
    throw e;
  }
  S.files = st.files;
  S.watch = st.watch;
  S.requests = st.requests;
  checkSmartResults();
  renderAutoAccept();
  if (st.git) S.git = st.git;
  renderEmpty();
  renderGit();
  renderMerge();
  renderFiles();
  renderPdfHead();
  renderWatch();
  renderRequests();
  if (S.doc) { renderHighlights(); renderMarks(); }
  notifyMessages();
  if (!S.file || !st.files.some((f) => f.name === S.file)) {
    if (st.files.length) return openFile(st.files[0].name);
    return;
  }
  const f = st.files.find((x) => x.name === S.file);
  if (!S.doc) {
    await loadFile();
    // first load (e.g. after reloading the page) with the PDF pane open: show the PDF right away
    if (isTex() && S.pdfOpen && !S.lastCompile) compile();
    return;
  }
  const changed = f.hash !== S.doc.hash || f.baseHash !== S.doc.baseHash || (f.groupsHash && f.groupsHash !== S.doc.groupsHash);
  // While Claude is still working on requests, hold its edits back: they would keep changing under the user's
  // eyes. They are shown once it has finished (or with "Show now"). Accept / reject from elsewhere (the accepted
  // text changed) is shown right away.
  const held = changed && claudeBusy() && f.baseHash === S.doc.baseHash && !S.showHeld;
  if (held !== !!S.held) { S.held = held; $('#heldBar').hidden = !held; }
  if (changed && !held && !S.dirty && !S.saving) await loadFile();
  if (!claudeBusy()) S.showHeld = false;
  else if ((f.baselineHash || null) !== (S.doc.baselineHash || null)) await reloadBaseline();
}

// Claude is working on requests from the app (a crashed chat stops counting after the watcher's time limit).
const claudeBusy = () => !!(S.watch && S.watch.state === 'working' && (S.requests || []).some((r) => r.status === 'in_progress'));
$('#heldShow').onclick = () => { S.showHeld = true; S.held = false; $('#heldBar').hidden = true; loadFile(); };
async function loadFile() {
  if (!S.file) return;
  const d = await api('GET', F());
  const fresh = !S.doc;
  const hadChanges = !fresh && S.reviewing ? S.hunks.length : 0;
  const prevHash = S.doc && S.doc.hash;
  S.doc = d;
  S.server = { base: d.base, current: d.current }; // last version known to be on disk (merge ancestor)
  const pending = d.current !== d.base;
  S.reviewing = pending;
  ed.setReview(null);
  ed.setMode(S.file.endsWith('.tex') ? 'tex' : 'md');
  ed.setDoc(d.current);
  if (fresh) ed.resetCursor();
  renderTexControls();
  ed.setReadOnly(false);
  $('#reviewBar').hidden = !pending;
  if (pending) {
    pop.hidden = true;
    S.segments = MDDiff.buildSegments(d.base, d.current);
    S.hunks = ed.setReview(S.segments);
    buildUnits();
    renderChangePos();
    const fu = currentChange(); // keep the reviewed change outlined across reloads
    if (fu) ed.setFocus(fu.idxs, fu.idxs[Math.min(S.unitPlace, fu.idxs.length - 1)]);
  } else {
    $('#placesList').hidden = true;
    S.segments = null;
    S.hunks = [];
    S.units = [];
  }
  renderHighlights();
  renderMarks();
  renderOutline();
  renderBaseline();
  if (S.viewBaseline) { if (d.baseline) return showBaselineText(); S.viewBaseline = false; renderBaseline(); }
  if (pending && !S.autoNoteFix) await autoAcceptNoteRemovals();
  // Auto-accept (opt-in per project): take Claude's edits as they arrive instead of reviewing them.
  if (S.reviewing && autoAcceptOn() && !S.autoAccepting) {
    const n = S.units.length;
    S.autoAccepting = true;
    try { await resolveHunk(-1, true); } finally { S.autoAccepting = false; }
    if (n) toast(`Accepted ${n} change${n > 1 ? 's' : ''} from Claude automatically.`, 5000);
    return;
  }
  // New changes from Claude: never move the user's cursor; offer to jump there instead.
  if (pending && !fresh && !S.autoNoteFix && d.hash !== prevHash && S.reviewing && S.hunks.length > hadChanges) {
    const n = S.units.length;
    toast(`Claude made ${n} change${n > 1 ? 's' : ''}.`, 10000, { label: 'Go to first change', fn: () => S.units.length && focusChange(S.units[0]) });
  }
}

// When Claude carries out an instruction it deletes the {>>…<<} note; that deletion needs no review.
// Drop every note that Claude removed from the accepted text, so only Claude's real edits remain to review.
async function autoAcceptNoteRemovals() {
  const cur = S.doc.current;
  const base = S.doc.base.replace(/\{>>[\s\S]*?<<\}/g, (m) => (cur.includes(m) ? m : ''));
  if (base === S.doc.base) return;
  S.autoNoteFix = true;
  try {
    await api('POST', `${F()}/resolve`, { base, current: S.doc.current, expectBase: S.doc.baseHash, expectCurrent: S.doc.hash });
    await loadFile();
  } catch {} finally { S.autoNoteFix = false; }
}

// ---------------- outline: sections / subsections, click to jump ----------------
function renderOutline() {
  const box = $('#outlineBox');
  const items = S.doc ? ed.getOutline() : [];
  box.hidden = !items.length;
  if (!items.length) { $('#outline').innerHTML = ''; S.outline = []; return; }
  const min = Math.min(...items.map((x) => x.level));
  S.outline = items;
  $('#outline').innerHTML = items
    .map((x, i) => `<li data-i="${i}" class="ol-l${Math.min(x.level - min, 3)}" title="${esc(x.html.replace(/<[^>]*>/g, ''))}">${x.html}</li>`)
    .join('');
  markActiveSection();
  markOutlineChanges();
}
function markActiveSection() {
  if (!S.outline || !S.outline.length) return;
  const top = ed.topPos();
  let cur = 0;
  S.outline.forEach((x, i) => { if (x.pos <= top) cur = i; });
  document.querySelectorAll('#outline li').forEach((li) => li.classList.toggle('active', +li.dataset.i === cur));
}
$('#outline').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  const pos = S.outline[+li.dataset.i].pos;
  ed.goTo(pos);
  setTimeout(markActiveSection, 50);
  // The PDF jumps to the same section.
  if (isTex() && S.pdfOpen && !S.viewBaseline) {
    const line = ed.view.state.doc.lineAt(Math.min(pos, ed.view.state.doc.length)).number;
    followLine = line;
    showLineInPdf(line, { quiet: true });
  }
});
let olRaf = 0;
ed.onScroll(() => { if (!olRaf) olRaf = requestAnimationFrame(() => { olRaf = 0; markActiveSection(); }); });

// ---------------- baseline: show every change relative to a fixed reference version ----------------
// Layers: baseline -> accepted text (teal, informational) and accepted -> current (Claude's pending changes,
// green / red, to accept or reject). Both are drawn on the same text.
function renderBaseline() {
  const bl = S.doc && S.doc.baseline;
  renderPdfHead();
  const btn = $('#baselineBtn');
  btn.hidden = !S.doc;
  btn.classList.toggle('on', !!bl && S.showBaseline);
  btn.title = bl
    ? (S.showBaseline ? `Hide the changes since “${bl.label}”` : `Show the changes since “${bl.label}”`)
    : 'Compare with a baseline version: show every change relative to it';
  const bar = $('#baselineBar');
  bar.classList.toggle('viewing', S.viewBaseline);
  document.querySelectorAll('#blView button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'base') === S.viewBaseline));
  $('#workspace').classList.toggle('viewing-baseline', S.viewBaseline);
  if (!bl || (!S.showBaseline && !S.viewBaseline)) {
    ed.setBaseline(null);
    S.blItems = [];
    bar.hidden = true;
    markOutlineChanges();
    return;
  }
  if (S.viewBaseline) {
    ed.setBaseline(null);
    S.blItems = [];
    $('#blLabel').textContent = bl.label;
    bar.hidden = false;
    markOutlineChanges();
    return;
  }
  const accepted = S.reviewing ? S.doc.base : ed.getDoc();
  S.blItems = MDDiff.baselineChanges(bl.text, accepted, S.reviewing ? S.segments : null);
  ed.setBaseline(S.blItems);
  const n = S.blItems.length;
  $('#blCount').textContent = n ? `${n} change${n > 1 ? 's' : ''}` : 'No changes';
  $('#blLabel').textContent = bl.label;
  $('#blLabel').title = `${bl.source && bl.source.startsWith('git:') ? 'Commit ' + bl.source.slice(4, 14) : bl.source || ''}${bl.setAt ? ' · set ' + new Date(bl.setAt).toLocaleString() : ''}`;
  $('#blPrev').disabled = $('#blNext').disabled = !n;
  $('#baselineBar').hidden = false;
  markOutlineChanges();
}
function scheduleBaseline() {
  if (!S.doc || !S.doc.baseline || !S.showBaseline || S.viewBaseline) return;
  clearTimeout(S.blT);
  S.blT = setTimeout(renderBaseline, 250);
}
async function reloadBaseline() {
  if (!S.file) return;
  const d = await api('GET', F());
  if (!S.doc) return;
  S.doc.baseline = d.baseline;
  S.doc.baselineHash = d.baselineHash;
  renderBaseline();
  renderFiles();
}
function markOutlineChanges() {
  const items = S.blItems || [];
  const lis = document.querySelectorAll('#outline li');
  if (!S.outline || !lis.length) return;
  lis.forEach((li) => {
    const i = +li.dataset.i, a = S.outline[i].pos, b = S.outline[i + 1] ? S.outline[i + 1].pos : Infinity;
    li.classList.toggle('bl-changed', items.some((x) => x.from >= a && x.from < b));
  });
}
function moveBaselineFocus(dir) {
  const items = ed.baselineItems().slice().sort((x, y) => x.from - y.from);
  if (!items.length) return;
  const cur = ed.getSelection().from;
  let k = items.findIndex((x) => x.idx === S.blFocus);
  if (k < 0) k = dir > 0 ? items.findIndex((x) => x.from > cur) : items.length - 1 - items.slice().reverse().findIndex((x) => x.from < cur);
  else k += dir;
  if (k < 0 || k >= items.length || Number.isNaN(k)) k = dir > 0 ? 0 : items.length - 1;
  const it = items[k];
  S.blFocus = it.idx;
  ed.scrollTo(it.from);
  setTimeout(() => ed.showBaselineBar(it.idx), 140);
}
$('#blPrev').onclick = () => moveBaselineFocus(-1);
$('#blNext').onclick = () => moveBaselineFocus(1);
$('#blHide').onclick = () => setShowBaseline(false);
$('#blChange').onclick = () => openBaselineDlg();
// Show the baseline itself (read-only), or go back to the current text.
async function setViewBaseline(on) {
  if (on === S.viewBaseline || (on && !(S.doc && S.doc.baseline))) return;
  if (on) await flushSave();
  S.viewBaseline = on;
  S.lastCompile = null;
  S.pdfShown = null;
  if (on) showBaselineText();
  else await loadFile();
  if (isTex() && S.pdfOpen) compile();
}
function showBaselineText() {
  pop.hidden = true;
  if (!form.hidden) hideCommentUI();
  ed.setReview(null);
  ed.setAnnotations([]);
  ed.setDoc(S.doc.baseline.text);
  ed.setReadOnly(true);
  $('#reviewBar').hidden = true; $('#placesList').hidden = true;
  $('#sugBar').hidden = true;
  $('#sendNotes').hidden = true;
  renderBaseline();
  renderOutline();
}
$('#blView').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) setViewBaseline(b.dataset.v === 'base');
});
function setShowBaseline(on) {
  if (!on && S.viewBaseline) setViewBaseline(false);
  S.showBaseline = on;
  localStorage.setItem('mds-baseline', on ? '1' : '0');
  renderBaseline();
}
$('#baselineBtn').onclick = () => {
  if (!S.doc) return;
  if (!S.doc.baseline) return openBaselineDlg();
  setShowBaseline(!S.showBaseline);
};

const blDlg = $('#baselineDlg');
let blUpload = null;
async function openBaselineDlg() {
  if (!S.doc) return;
  await flushSave();
  const f = blDlg.querySelector('form');
  f.reset();
  blUpload = null;
  const bl = S.doc.baseline;
  blDlg.querySelector('.dlg-file').textContent = S.file;
  blDlg.querySelector('.bl-current').innerHTML = bl
    ? `Current baseline: <b>${esc(bl.label)}</b>${bl.setAt ? ` <span class="muted">· set ${esc(new Date(bl.setAt).toLocaleString())}</span>` : ''}`
    : '<span class="muted">This file has no baseline yet.</span>';
  blDlg.querySelector('[data-act=remove]').hidden = !bl;
  const sel = f.rev;
  sel.innerHTML = '<option value="">Loading commits…</option>';
  const gitRow = blDlg.querySelector('[data-src=git]');
  gitRow.hidden = !(S.git && S.git.enabled);
  showBlRows();
  blDlg.showModal();
  if (S.git && S.git.enabled) {
    try {
      const commits = await api('GET', `${P()}/git/log?file=${enc(S.file)}`);
      sel.innerHTML = commits.length
        ? commits.map((c) => `<option value="${esc(c.rev)}" data-subject="${esc(c.subject)}">${esc(c.date.slice(0, 10))} · ${esc(c.subject.slice(0, 70))}${c.refs ? ` (${esc(c.refs.replace(/HEAD -> /, ''))})` : ''}</option>`).join('')
        : '<option value="">No commits of this file yet</option>';
    } catch (e) { sel.innerHTML = `<option value="">${esc(e.message)}</option>`; }
  }
}
function showBlRows() {
  const src = blDlg.querySelector('[name=src]:checked').value;
  blDlg.querySelectorAll('[data-show-src]').forEach((x) => (x.hidden = x.dataset.showSrc !== src));
  blDlg.querySelector('.bl-all').hidden = src === 'text';
}
blDlg.addEventListener('change', (e) => {
  if (e.target.name === 'src') showBlRows();
  if (e.target.name === 'upload' && e.target.files[0]) {
    const file = e.target.files[0];
    file.text().then((t) => {
      blUpload = { name: file.name, text: t };
      blDlg.querySelector('[name=paste]').value = t;
    });
  }
});
blDlg.addEventListener('click', async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  const f = blDlg.querySelector('form');
  if (act === 'cancel') return blDlg.close();
  if (act === 'remove') {
    if (!confirm(`Remove the baseline of ${S.file}? (Only the comparison goes away; your text is not changed.)`)) return;
    await api('DELETE', `${F()}/baseline`).catch((x) => toast(x.message));
    blDlg.close();
    toast('Baseline removed.');
    return reloadBaseline();
  }
  if (act !== 'set') return;
  const src = f.src.value;
  const body = { source: src, all: f.all.checked, label: f.label.value.trim() };
  if (src === 'git') {
    if (!f.rev.value) return toast('Choose a commit.');
    body.rev = f.rev.value;
  } else if (src === 'text') {
    body.text = f.paste.value;
    if (!body.text.trim()) return toast('Choose a file or paste the baseline text.');
    body.fileName = blUpload ? blUpload.name : 'pasted text';
  }
  if (!body.label) body.label = 'Baseline';
  try {
    const r = await api('POST', `${F()}/baseline`, body);
    blDlg.close();
    toast(`Baseline set${r.files.length > 1 ? ` for ${r.files.length} files` : ''}: “${body.label}”.${r.missing.length ? ` Not in that commit: ${r.missing.join(', ')}.` : ''}`, 5000);
    S.showBaseline = true;
    localStorage.setItem('mds-baseline', '1');
    await reloadBaseline();
    refreshState();
  } catch (x) { toast(x.message, 7000); }
});

// ---------------- suggestions / instructions (edit modes) ----------------
function setEditMode(mode) {
  S.editMode = mode;
  localStorage.setItem('mds-editmode', mode);
  ed.setEditMode(mode);
  document.querySelectorAll('#editMode button').forEach((b) => b.classList.toggle('on', b.dataset.em === mode));
  $('#editMode').dataset.mode = mode;
  const banner = $('#modeBanner');
  banner.hidden = mode === 'edit';
  banner.dataset.mode = mode;
  banner.querySelector('span').innerHTML = mode === 'suggest'
    ? '<b>Suggest mode</b> — what you add or delete is kept as a suggestion (blue / orange) to accept or reject later.'
    : mode === 'instruct'
      ? '<b>Instruct mode</b> — what you type becomes a note for Claude; your text itself is not changed.'
      : '';
}
$('#modeBanner').addEventListener('click', (e) => { if (e.target.dataset.em) { setEditMode('edit'); ed.focus(); } });
$('#editMode').addEventListener('click', (e) => {
  const m = e.target.dataset.em;
  if (!m) return;
  setEditMode(m);
  if (m === 'instruct') toast('Instruct: type where you want something done — your text becomes a note for Claude. Then click “Send to Claude”.', 6000);
  if (m === 'suggest') toast('Suggest: your additions show in blue and removals in orange, to accept or reject later.', 5000);
  ed.focus();
});
function renderMarks() {
  if (!S.doc || S.viewBaseline) return;
  const marks = ed.getMarks();
  const sugs = marks.filter((m) => m.type !== 'note').length;
  $('#sugBar').hidden = !sugs || S.reviewing;
  $('#sugCount').textContent = sugs;
  const unsent = marks.filter((m) => m.type === 'note' && !m.sent && m.content.trim());
  const btn = $('#sendNotes');
  btn.hidden = !unsent.length;
  btn.textContent = `➤ Send ${unsent.length} instruction${unsent.length > 1 ? 's' : ''} to Claude`;
}
$('#sugAccept').onclick = () => ed.resolveSuggestions(true);
$('#sugReject').onclick = () => ed.resolveSuggestions(false);
$('#sendNotes').onclick = () => sendNotes();
// Send all unsent instructions, or only the one starting at `only` (from its hover bar).
async function sendNotes(only) {
  await flushSave();
  const text = ed.getDoc();
  const notes = ed.getMarks().filter((m) => m.type === 'note' && !m.sent && m.content.trim() && (only == null || m.from === only));
  if (!notes.length) return;
  const clean = (s) => s.replace(/\{\+\+([\s\S]*?)\+\+\}|\{--([\s\S]*?)--\}|\{>>([\s\S]*?)<<\}/g, (_, a) => a ?? '');
  const items = notes.map((m) => ({
    text: m.content.trim(),
    line: lineOf(text, m.from),
    before: clean(text.slice(Math.max(0, m.from - 300), m.from)).slice(-160),
    after: clean(text.slice(m.to, m.to + 300)).slice(0, 160),
  }));
  try {
    await api('POST', `${P()}/requests`, {
      type: 'instructions', file: S.file, items,
      text: items.length === 1 ? items[0].text : `${items.length} instructions: ` + items.map((x) => `“${x.text}”`).join('; '),
    });
    ed.markNotesSent(notes.map((m) => m.from)); // stored in the file, so "sent" stays on these notes
    await flushSave();
    const what = notes.length === 1 ? 'Instruction' : 'Instructions';
    toast(S.watch.state === 'off' ? `${what} saved. No chat is watching this project yet.` : `${what} sent to Claude.`);
    await refreshState();
    renderMarks();
  } catch (e) { toast(e.message); }
}

// ---------------- rendering ----------------
function renderEmpty() {
  const none = !S.project;
  $('#empty').hidden = !none;
  $('#workspace').hidden = none;
  $('#filesTitle').hidden = none;
  $('#comments').style.visibility = none ? 'hidden' : 'visible';
  if (none) {
    $('#crumb').textContent = '';
    $('#watchBadge').hidden = true;
    $('#fileList').innerHTML = '';
    $('#reviewBar').hidden = true; $('#placesList').hidden = true;
    $('#baselineBar').hidden = true;
    $('#baselineBtn').hidden = true;
    $('#outlineBox').hidden = true;
  }
}

function renderProjects() {
  $('#projectList').innerHTML = S.projects
    .map(
      (p) => `<li data-p="${esc(p.name)}" class="${p.name === S.project ? 'active' : ''}" title="${esc(watchText(p.watch, p.name).title)}">
        <span class="dot ${p.watch.state}"></span>${esc(p.name)}${p.open ? `<span class="count">${p.open}</span>` : ''}</li>`
    )
    .join('');
}
function renderFiles() {
  if (S.renaming) return;
  $('#fileList').innerHTML = S.files
    .map(
      (f) => `<li data-f="${esc(f.name)}" class="${f.name === S.file ? 'active' : ''}" title="Double-click to rename">${f.name.endsWith('.tex') ? '<span class="ftype">TeX</span>' : '📄'} ${esc(f.name)}${
        f.pending ? '<span class="pend" title="Has suggested changes to review">● changes</span>' : ''
      }${f.baselineHash && f.baselineHash !== f.baseHash && !f.pending ? '<span class="bl-pend" title="Differs from its baseline">Δ</span>' : ''}<button class="fdel" title="Delete this file">✕</button></li>`
    )
    .join('');
}

function watchText(w, name) {
  if (w.state === 'watching') return { label: 'Watched by Claude', title: 'A Claude chat is watching this project and will act on new comments.' };
  if (w.state === 'working') return { label: 'Claude is working…', title: 'A Claude chat picked up your requests and is working on them.' };
  return {
    label: 'Not watched',
    title: `No chat is watching. In a Claude chat opened in this folder, say: “watch project ${name}”. Requests you send are kept until a chat starts watching.`,
  };
}
function renderWatch() {
  const b = $('#watchBadge');
  const t = watchText(S.watch, S.project);
  b.hidden = false;
  b.className = 'badge ' + S.watch.state;
  b.innerHTML = `<span class="dot ${S.watch.state}"></span>${t.label}`;
  b.title = t.title;
  $('#crumb').innerHTML = `${esc(S.project)} <span>/ ${esc(S.file || '')}</span>`;
}

function setRaw(raw) {
  S.raw = raw;
  localStorage.setItem('mds-raw', raw ? '1' : '0');
  ed.setRaw(raw);
  $('#rawToggle').classList.toggle('on', raw);
  $('#rawToggle').textContent = raw ? 'Hide source' : 'Show source';
}
$('#rawToggle').onclick = () => setRaw(!S.raw);
$('#searchBtn').onclick = () => ed.toggleSearch();
// ▢ Box: wrap the selected lines in a colored box (::: color … :::), or start an empty one at the cursor.
$('#boxBtn').onclick = () => { $('#boxPalette').hidden = !$('#boxPalette').hidden; };
$('#boxPalette').addEventListener('mousedown', (e) => e.preventDefault());
$('#boxPalette').addEventListener('click', (e) => {
  const b = e.target.closest('[data-box]');
  if (!b) return;
  $('#boxPalette').hidden = true;
  if (S.editMode === 'instruct') return toast('Switch to Edit or Suggest to add a box.');
  if (S.viewBaseline) return toast('This is the baseline (read-only). Switch to “Current” to edit.');
  ed.insertBox(b.dataset.box);
});
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#boxWrap')) $('#boxPalette').hidden = true; });
// ⌘F / Ctrl+F anywhere in the app searches the document (the browser's own find can't see off-screen text).
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 'f' || !S.doc) return;
  if (e.target.closest && e.target.closest('.cm-editor')) return; // the editor handles it itself
  if (e.target.matches && e.target.matches('textarea, input') && !e.target.closest('.cm-search')) return;
  e.preventDefault();
  ed.openSearch();
});

// --- comment / message highlights inside the editor ---
function anchor(r, text) {
  if (!r.quote) return null;
  let best = -1, bd = Infinity, i = text.indexOf(r.quote);
  while (i !== -1) {
    const d = Math.abs(i - (r.start || 0));
    if (d < bd) { bd = d; best = i; }
    i = text.indexOf(r.quote, i + 1);
  }
  return best < 0 ? null : { start: best, end: best + r.quote.length };
}
const isClosed = (r) => r.status === 'done' || r.status === 'read';
function renderHighlights() {
  // The current smart-search result is highlighted in every mode (also while reviewing Claude's changes).
  const hit = S.smartHit && S.smartHit.file === S.file && !S.viewBaseline ? [{ from: S.smartHit.from, to: S.smartHit.to, cls: 'smart' }] : [];
  if (S.viewBaseline) return ed.setAnnotations([]);
  if (S.reviewing && !(S.draft && !form.hidden)) return ed.setAnnotations(hit);
  const text = ed.getDoc();
  const list = [...hit];
  for (const r of S.requests) {
    if (!r.quote || r.file !== S.file) continue;
    if (r.type === 'message' ? r.status !== 'unread' : r.status === 'done') continue;
    const a = anchor(r, text);
    if (a) list.push({ from: a.start, to: a.end, cls: (r.type === 'message' ? 'msg' : r.status) + (r.id === S.hotReq ? ' hot' : '') });
  }
  if (S.draft && S.draft.file === S.file && !form.hidden) {
    const a = anchor(S.draft, text);
    if (a) list.push({ from: a.start, to: a.end, cls: 'draft' });
  }
  ed.setAnnotations(list);
}

// --- requests panel ---
function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}
const STATUS = { pending: 'Sent', in_progress: 'Claude working', done: 'Done', unread: 'New', read: 'Read' };
function renderRequests() {
  const showDone = $('#showDone').checked;
  const list = S.requests
    .filter((r) => !r.file || r.file === S.file)
    .filter((r) => showDone || !isClosed(r) || Date.now() - (r.doneAt || r.created || 0) < 10 * 60 * 1000)
    .slice()
    .reverse();
  const text = S.doc ? ed.getDoc() : '';
  const key = JSON.stringify([list, S.hotReq, showDone, text.length, S.replyTo]);
  if (key === S.lastReqJSON) return;
  S.lastReqJSON = key;
  // A reply being typed must survive this re-render (the list refreshes when Claude answers).
  const rb = document.querySelector('.replybox textarea');
  const draft = rb && { value: rb.value, focus: document.activeElement === rb, a: rb.selectionStart, b: rb.selectionEnd };
  const scroll = $('#requestList').scrollTop;
  $('#requestList').innerHTML = list.length
    ? list.map((r) => cardHTML(r, text)).join('')
    : `<div class="empty-note">Select text in the editor and click <b>💬 Comment</b>, or write a request below. Claude's messages to you show up here too.${
        S.watch.state === 'off' ? '<br><br>No chat is watching this project yet — requests are queued until one does.' : ''
      }</div>`;
  $('#requestList').scrollTop = scroll;
  const nb = document.querySelector('.replybox textarea');
  if (draft && nb) {
    nb.value = draft.value;
    if (draft.focus) { nb.focus(); nb.setSelectionRange(draft.a, draft.b); }
  }
}
function cardHTML(r, text) {
  if (r.type === 'search') {
    const res = r.results || [];
    return `<div class="req ${r.status}" data-id="${r.id}">
      <div class="head"><span class="pill">✨ Search</span> ${ago(r.created)}
        <button class="x" data-del="${r.id}" title="Delete">✕</button></div>
      <div class="t">${esc(r.prompt || r.text)}</div>
      ${r.status === 'done'
        ? `<div class="reply"><b>Claude:</b> ${esc(r.reply || '')}</div>${res.length ? `<div class="sres">${res.map((x, k) =>
            `<button data-sres="${r.id}" data-k="${k}" title="${esc(x.why || '')}"><span class="ln">${x.line ? 'line ' + x.line : '?'}</span>${esc(x.why || x.quote)}</button>`).join('')}</div>` : ''}`
        : '<div class="reply">Searching…</div>'}
    </div>`;
  }
  const detached = r.quote && !isClosed(r) && !anchor(r, text);
  const quote = r.quote
    ? `<div class="q${detached ? ' detached' : ''}" data-jump="${r.id}" title="${detached ? 'Text no longer found' : 'Show in editor'}">${esc(r.quote)}</div>`
    : '';
  if (r.type === 'message')
    return `<div class="req msg ${r.status}" data-id="${r.id}">
      <div class="head"><span class="pill msg">Claude</span>${r.status === 'unread' ? '<span class="pill unread">New</span>' : ''}
        ${ago(r.created)}${r.file ? '' : ' · whole project'}
        <button class="x" data-del="${r.id}" title="Delete">✕</button></div>
      ${quote}
      <div class="t">${esc(r.text)}</div>
      ${S.replyTo === r.id
        ? `<div class="replybox"><textarea rows="2" placeholder="Reply to Claude… (⌘↵ to send)"></textarea>
           <div class="cf-actions"><button class="ghost" data-cancelreply="1">Cancel</button><button class="primary" data-sendreply="${r.id}">Send reply</button></div></div>`
        : `<div class="msg-actions"><button data-reply="${r.id}">Reply</button>${
            r.status === 'unread' ? `<button class="ghost" data-read="${r.id}">✓ Got it</button>` : ''
          }</div>`}
    </div>`;
  // A question (Claude answered without editing, or the text asks something) looks different from a change request.
  const question = r.answer === true || /\?\s*$/.test(r.text || '');
  return `<div class="req ${r.status}${question ? ' question' : ''}" data-id="${r.id}">
    <div class="head">${question ? '<span class="pill question">❓ Question</span>' : ''}<span class="pill ${r.status}">${STATUS[r.status] || r.status}</span>
      ${question ? '' : r.type === 'comment' ? 'Comment' : r.replyTo ? 'Your reply' : 'Request'}${question ? '' : ' · '}${ago(r.created)}${r.file ? '' : ' · whole project'}
      <button class="x" data-del="${r.id}" title="Delete">✕</button></div>
    ${quote}
    <div class="t">${esc(r.text)}</div>
    ${r.reply ? `<div class="reply"><b>${question ? 'Answer' : 'Claude'}:</b> ${esc(r.reply)}</div>` : ''}
  </div>`;
}

// ---------------- saving the user's edits ----------------
// Map a position in the current text to the accepted (base) text, using the review segments.
// Inside Claude's inserted text there is no base text; a deleted passage sits at its position.
function toBase(p) {
  let c = 0, b = 0;
  for (const s of S.segments) {
    if (s.eq != null) {
      if (p <= c + s.eq.length) return b + (p - c);
      c += s.eq.length; b += s.eq.length;
    } else {
      if (p === c) return b;
      if (p <= c + s.ins.length) return b + s.del.length;
      c += s.ins.length; b += s.del.length;
    }
  }
  return b;
}
function insideClaudeText(p) {
  let c = 0;
  for (const s of S.segments) {
    if (s.eq != null) { c += s.eq.length; continue; }
    if (s.ins && p >= c && p <= c + s.ins.length) return true;
    c += s.ins.length;
  }
  return false;
}
// Editing while Claude's changes are under review: edits inside Claude's text change its suggestion;
// edits elsewhere are the user's own and go into the accepted text as well, so they never show as Claude's.
function onReviewEdit(changes) {
  const edits = [];
  changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
    if (insideClaudeText(fromA) && insideClaudeText(toA)) return; // only Claude's suggestion changes
    const bFrom = toBase(fromA), bTo = Math.max(bFrom, toBase(toA));
    edits.push({ bFrom, bTo, text: ins.toString() });
  });
  let base = S.doc.base;
  for (const e of edits.sort((x, y) => y.bFrom - x.bFrom)) base = base.slice(0, e.bFrom) + e.text + base.slice(e.bTo);
  const current = ed.getDoc();
  S.doc.base = base;
  S.doc.current = current;
  S.segments = MDDiff.buildSegments(base, current);
  S.reviewDirty = true;
  S.dirty = true;
  setTimeout(() => {
    if (base === current) { S.reviewing = false; ed.setReview(null); $('#reviewBar').hidden = true; $('#placesList').hidden = true; }
    else { S.hunks = ed.setReview(S.segments); buildUnits(); renderChangePos(); }
    renderMarks();
    scheduleBaseline();
  }, 0);
  $('#saveState').textContent = 'Unsaved…';
  clearTimeout(S.saveT);
  S.saveT = setTimeout(save, 600);
}
function onUserEdit(changes) {
  if (!S.doc) return;
  // The baseline is read-only: undo anything that slipped through (e.g. a hover button on markup in it).
  if (S.viewBaseline) { setTimeout(() => S.viewBaseline && ed.setDoc(S.doc.baseline.text), 0); return; }
  if (S.reviewing) return onReviewEdit(changes);
  S.dirty = true;
  $('#saveState').textContent = 'Unsaved…';
  clearTimeout(S.saveT);
  S.saveT = setTimeout(save, 600);
  renderHighlights();
  renderMarks();
  clearTimeout(S.outlineT);
  S.outlineT = setTimeout(renderOutline, 400);
  scheduleBaseline();
}
async function save() {
  if (!S.doc || !S.dirty) return;
  if (S.saving) { S.saveAgain = true; return; }
  S.saving = true;
  const content = ed.getDoc();
  $('#saveState').textContent = 'Saving…';
  if (S.reviewDirty) {
    // Save both the accepted text and the text with Claude's (possibly edited) suggestions.
    const base = S.doc.base;
    try {
      const r = await api('POST', `${F()}/resolve`, { base, current: content, expectBase: S.savedBaseHash || S.doc.baseHash, expectCurrent: S.savedHash || S.doc.hash });
      S.savedHash = r.hash; S.savedBaseHash = r.baseHash;
      S.doc.hash = r.hash; S.doc.baseHash = r.baseHash;
      S.server = { base, current: content };
      if (ed.getDoc() === content && S.doc.base === base) { S.dirty = false; S.reviewDirty = false; S.savedHash = S.savedBaseHash = null; $('#saveState').textContent = 'Saved'; }
      else S.saveAgain = true;
      if (base === content) await loadFile();
    } catch (e) {
      if (e.status === 409) await mergeAfterConflict();
      else { toast(e.message, 7000); S.dirty = false; S.reviewDirty = false; S.savedHash = S.savedBaseHash = null; await loadFile(); }
    } finally {
      S.saving = false;
      if (S.saveAgain) { S.saveAgain = false; if (S.dirty) save(); }
    }
    return;
  }
  try {
    const r = await api('POST', `${F()}/save`, { content, expect: S.doc.hash });
    Object.assign(S.doc, { current: content, base: content, hash: r.hash, baseHash: r.hash });
    S.server = { base: content, current: content };
    if (ed.getDoc() === content) { S.dirty = false; $('#saveState').textContent = 'Saved'; }
    else S.saveAgain = true;
    scheduleCompile();
  } catch (e) {
    if (e.status === 409) {
      await mergeAfterConflict(e.data && e.data.conflictFile);
    } else {
      $('#saveState').textContent = 'Save failed';
      toast(e.message);
    }
  } finally {
    S.saving = false;
    if (S.saveAgain) { S.saveAgain = false; if (S.dirty) save(); }
  }
}
// Claude (or git) changed the file while the user had unsaved typing: merge instead of throwing the typing away.
// Ancestor = last version known on disk; mine = the editor; theirs = the file now.
async function mergeAfterConflict(backupFile) {
  // The editor stays editable (making it read-only would take the cursor away from the user);
  // anything typed while merging is merged in afterwards.
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = await api('GET', F());
      const anc = S.server || { base: fresh.base, current: fresh.current };
      const mineC = ed.getDoc();
      const mineB = S.reviewing ? S.doc.base : mineC;
      const c = MDDiff.merge3(anc.current, mineC, fresh.current);
      const b = MDDiff.merge3(anc.base, mineB, fresh.base);
      try {
        await api('POST', `${F()}/resolve`, { base: b.text, current: c.text, expectBase: fresh.baseHash, expectCurrent: fresh.hash });
      } catch (x) {
        if (x.status === 409) continue; // changed again meanwhile: retry
        throw x;
      }
      S.dirty = false; S.reviewDirty = false; S.savedHash = S.savedBaseHash = null;
      const lost = c.conflicts + b.conflicts;
      toast(lost
        ? `Claude edited the same words you were changing; ${lost} of your edits kept Claude's version.${backupFile ? ` Your full version is saved in ${backupFile}.` : ''}`
        : 'Claude changed this file while you were typing — your text was kept and merged.', 7000);
      $('#saveState').textContent = 'Saved';
      const typed = ed.getDoc(); // includes keystrokes made during the merge
      await loadFile();
      if (typed !== mineC) {
        const m = MDDiff.merge3(mineC, typed, c.text);
        if (m.text !== ed.getDoc()) {
          ed.setDoc(m.text);
          S.dirty = true;
          if (S.reviewing) S.reviewDirty = true;
          clearTimeout(S.saveT);
          S.saveT = setTimeout(save, 300);
        }
      }
      return;
    }
    throw new Error('The file keeps changing; please try again.');
  } catch (x) {
    toast(x.message, 7000);
  }
}
async function flushSave() {
  clearTimeout(S.saveT);
  if (S.dirty) await save();
  while (S.saving) await new Promise((r) => setTimeout(r, 50));
}

// ---------------- review: accept / reject ----------------
// Claude groups its edits into logical changes (cli.js group). A "unit" is one logical change: the hunks of a
// group (possibly far apart), or a single hunk that is in no group. Review steps through units, and accept /
// reject always applies to a whole unit.
function buildUnits() {
  const owner = MDDiff.matchGroups(S.segments, (S.doc && S.doc.groups) || []);
  const labels = new Map(((S.doc && S.doc.groups) || []).map((g) => [g.id, g.label]));
  const byKey = new Map();
  for (const h of S.hunks) {
    const g = owner.get(h.idx), key = g || `h${h.idx}`;
    if (!byKey.has(key)) byKey.set(key, { key, label: g ? labels.get(g) : '', idxs: [], places: [], pos: h.pos });
    const u = byKey.get(key);
    u.idxs.push(h.idx);
    u.places.push(h.pos);
  }
  S.units = [...byKey.values()].sort((a, b) => a.pos - b.pos);
  S.unitOf = new Map();
  for (const u of S.units) for (const i of u.idxs) S.unitOf.set(i, u);
}
// one: only this place of a change made in several places (the rest of the change stays to review)
async function resolveHunk(idx, accept, { one = false } = {}) {
  await flushSave();
  if (!S.segments) return;
  const u = idx === -1 || one ? null : S.unitOf && S.unitOf.get(idx);
  const at = idx === -1 ? null : u ? u.pos : (S.hunks.find((h) => h.idx === idx) || {}).pos;
  const whole = one && S.unitOf && S.unitOf.get(idx); // the change this place belongs to
  const keep = whole && whole.idxs.length > 1 ? { key: whole.key, place: Math.max(0, whole.idxs.indexOf(idx)) } : null;
  const out = MDDiff.resolve(S.segments, u ? u.idxs : idx, accept);
  const base = accept ? out : S.doc.base;
  const current = accept ? S.doc.current : out;
  try {
    await api('POST', `${F()}/resolve`, { base, current, expectBase: S.doc.baseHash, expectCurrent: S.doc.hash });
  } catch (e) {
    toast(e.status === 409 ? 'Claude changed the file meanwhile — refreshed, please review again.' : e.message);
  }
  await loadFile();
  scheduleCompile();
  // one place of a change: stay on that change (its other places); otherwise continue with the next change
  const same = keep && S.units.find((x) => x.key === keep.key);
  if (same) focusChange(same, Math.min(keep.place, same.places.length - 1));
  else if (at != null) goToChangeAfter(at);
}
// The first change at or after `pos` (wrapping around), highlighted with its accept / reject bar open.
function goToChangeAfter(pos) {
  if (!S.reviewing || !S.units.length) { toast('All of Claude’s changes are reviewed.', 3000); return; }
  focusChange(S.units.find((u) => u.pos >= pos) || S.units[0]);
}
// Highlight a logical change (all its places) and show its `place`-th place (and the same spot in the PDF).
function focusChange(u, place = 0) {
  S.focusUnit = u.key;
  S.unitPlace = place;
  renderChangePos();
  const pos = u.places[place], idx = u.idxs[place];
  ed.setFocus(u.idxs, idx); // outline and number every place of the change, the shown one strongest
  ed.scrollTo(pos);
  if (isTex() && S.pdfOpen && !S.viewBaseline) showLineInPdf(ed.view.state.doc.lineAt(Math.min(pos, ed.view.state.doc.length)).number, { quiet: true });
  setTimeout(() => {
    document.querySelectorAll('#editorHost .cm-focus-hunk').forEach((x) => x.classList.remove('cm-focus-hunk'));
    for (const i of u.idxs) document.querySelectorAll(`#editorHost [data-h="${i}"]`).forEach((x) => x.classList.add('cm-focus-hunk'));
    ed.showChangeBar(idx);
  }, 120);
}
function currentChange() {
  return S.units.find((u) => u.key === S.focusUnit);
}
async function resolveCurrent(accept) {
  const u = currentChange();
  if (!u) return S.units.length && focusChange(S.units[0]); // first press: show which change is next
  await resolveHunk(u.idxs[0], accept);
}
// What a change made in several places consists of: one row per place (line, removed → added text); click a row
// to show that place. Shown under the review bar while such a change is highlighted.
function renderPlacesList(u) {
  const box = $('#placesList');
  if (!u || u.places.length < 2 || !S.segments) { box.hidden = true; box.innerHTML = ''; return; }
  const short = (t) => { t = t.replace(/\s+/g, ' ').trim(); return t.length > 70 ? t.slice(0, 70) + '…' : t; };
  box.innerHTML = `<div class="pl-title">“${esc(u.label || 'This change')}” — ${u.places.length} places (accept / reject all applies to every one of them):</div>` + u.idxs.map((i, k) => {
    const sg = S.segments[i] || {}, line = ed.view.state.doc.lineAt(Math.min(u.places[k], ed.view.state.doc.length)).number;
    const del = sg.del && sg.del.trim() ? `<del>${esc(short(sg.del))}</del>` : '';
    const ins = sg.ins && sg.ins.trim() ? `<ins>${esc(short(sg.ins))}</ins>` : '';
    // a few words around the place, so places with the same edit can be told apart
    const cur = S.doc.current, at = u.places[k], end = at + (sg.ins || '').length;
    let before = cur.slice(Math.max(0, at - 30), at).replace(/\s+/g, ' ');
    if (at > 30) before = before.replace(/^\S*\s/, ''); // drop a cut-off first word
    let after = cur.slice(end, end + 30).replace(/\s+/g, ' ');
    if (end + 30 < cur.length) after = after.replace(/\s\S*$/, '');
    return `<button data-k="${k}" class="${k === S.unitPlace ? 'cur' : ''}"><span class="pl-k">${k + 1}/${u.places.length}</span><span class="pl-line">line ${line}</span><span class="pl-ctx">…${esc(before)}${del}${ins}${esc(after)}…</span></button>`;
  }).join('');
  box.hidden = false;
}
$('#placesList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-k]'), u = currentChange();
  if (b && u) focusChange(u, +b.dataset.k);
});
// Accept / reject only the place of the change that is shown (the other places stay to review).
async function resolvePlace(accept) {
  const u = currentChange();
  if (!u) return;
  await resolveHunk(u.idxs[S.unitPlace] ?? u.idxs[0], accept, { one: true });
}
$('#acceptPlace').onclick = () => resolvePlace(true);
$('#acceptPlace').onmouseenter = $('#rejectPlace').onmouseenter = () => { const u = currentChange(); if (u) $('#acceptPlace').title = $('#rejectPlace').title = `Only place ${S.unitPlace + 1} of ${u.places.length} (solid outline)`; };
$('#rejectPlace').onclick = () => resolvePlace(false);
// The places of one logical change, one after the other.
$('#changePlaces').onclick = () => {
  const u = currentChange();
  if (u && u.places.length > 1) focusChange(u, (S.unitPlace + 1) % u.places.length);
};
$('#acceptOne').onclick = () => resolveCurrent(true);
$('#rejectOne').onclick = () => resolveCurrent(false);
$('#acceptAll').onclick = () => resolveHunk(-1, true);
$('#rejectAll').onclick = () => resolveHunk(-1, false);
function moveFocus(dir) {
  if (!S.units.length) return;
  let pos = S.units.findIndex((u) => u.key === S.focusUnit);
  pos = pos < 0 ? (dir > 0 ? 0 : S.units.length - 1) : (pos + dir + S.units.length) % S.units.length;
  focusChange(S.units[pos]);
}
$('#nextChange').onclick = () => moveFocus(1);
$('#prevChange').onclick = () => moveFocus(-1);
$('#firstChange').onclick = () => S.units.length && focusChange(S.units[0]);
// The number of Claude's changes, and "3 / 12" between the arrows for the highlighted one.
function renderChangePos() {
  const n = S.units.length, k = S.units.findIndex((u) => u.key === S.focusUnit), u = S.units[k];
  $('#changeCount').textContent = n;
  $('#changePos').textContent = n && k >= 0 ? `${k + 1} / ${n}` : '';
  $('#changeLabel').textContent = u && u.label ? u.label : '';
  $('#changeLabel').title = u && u.label ? u.label : '';
  const pl = $('#changePlaces');
  pl.hidden = !u || u.places.length < 2;
  $('#placeBtns').hidden = pl.hidden;
  if (u) pl.textContent = `📍 place ${S.unitPlace + 1} of ${u.places.length} ›`;
  renderPlacesList(u);
}

// ---------------- comments on selected text ----------------
const pop = $('#commentPop'), form = $('#commentForm');
let lastMouse = { x: 200, y: 200 };
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

function captureSelection() {
  if (!S.doc || S.viewBaseline) return null;
  const { from, to } = ed.getSelection();
  const text = ed.getDoc();
  if (to - from < 1 || !text.slice(from, to).trim()) return null;
  return { start: from, end: to, quote: text.slice(from, to) };
}
function showPop(sel, x, y, convertOnly = false) {
  S.sel = sel;
  // Which kind is the selection now? (to grey out the matching "Make" button)
  const marks = ed.marksAt(sel.start, sel.end);
  const kinds = new Set(marks.map((m) => m.type));
  const current = kinds.size === 1 && (sel.start === sel.end || marks.every((m) => m.from <= sel.start && m.to >= sel.end)) ? [...kinds][0] : kinds.size ? 'mixed' : 'text';
  pop.querySelectorAll('[data-conv]').forEach((b) => {
    b.classList.toggle('on', b.dataset.conv === current);
    b.disabled = b.dataset.conv === current;
  });
  $('#commentBtn').hidden = convertOnly;
  pop.style.left = Math.max(8, Math.min(x - 40, innerWidth - 300)) + 'px';
  pop.style.top = Math.max(y - (convertOnly ? 46 : 80), 8) + 'px';
  pop.hidden = false;
}
function hideCommentUI() {
  if (!form.hidden) { S.draft = null; setTimeout(renderHighlights, 0); }
  pop.hidden = true;
  form.hidden = true;
}
document.addEventListener('mousemove', (e) => (lastMouse = { x: e.clientX, y: e.clientY }));
$('#editorHost').addEventListener('mouseup', (e) => setTimeout(() => {
  const sel = captureSelection();
  if (sel) return showPop(sel, e.clientX, e.clientY);
  // A click inside a suggestion or instruction: offer to change its kind.
  const { from, to } = ed.getSelection();
  if (from === to && !S.viewBaseline && ed.marksAt(from, from).length) return showPop({ start: from, end: from, quote: '' }, e.clientX, e.clientY, true);
  pop.hidden = true;
}, 0));
pop.addEventListener('click', (e) => {
  const t = e.target.dataset.conv;
  if (!t || !S.sel) return;
  const names = { text: 'plain text', ins: 'a suggestion', note: 'an instruction' };
  if (ed.convertRange(S.sel.start, S.sel.end, t)) toast(`Changed to ${names[t]}.`, 2500);
  pop.hidden = true;
  S.sel = null;
  ed.focus();
});
$('#editorHost').addEventListener('keyup', (e) => {
  if (!e.shiftKey) return;
  const sel = captureSelection();
  if (!sel) return (pop.hidden = true);
  const c = ed.coordsAt(sel.end);
  showPop(sel, c ? c.left : lastMouse.x, c ? c.top : lastMouse.y);
});
document.addEventListener('mousedown', (e) => {
  if (!pop.contains(e.target) && !form.contains(e.target)) pop.hidden = true;
});
pop.addEventListener('mousedown', (e) => e.preventDefault());
$('#commentBtn').onclick = () => openCommentForm();
$('#editorHost').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyM') {
    const sel = captureSelection();
    if (sel) { e.preventDefault(); S.sel = sel; openCommentForm(); }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); flushSave(); }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'b' && isTex()) { e.preventDefault(); compile(); }
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g' && S.doc) { e.preventDefault(); openGoto(); }
});

// ---------------- go to line (↧ Line, Ctrl+G) ----------------
function openGoto() {
  const i = $('#gotoInput');
  const n = ed.view.state.doc.lines, cur = ed.view.state.doc.lineAt(ed.getSelection().from).number;
  i.placeholder = `1–${n}`;
  i.title = `Line number (1–${n}; you are on line ${cur}), then Enter. Esc cancels.`;
  i.value = '';
  $('#gotoBtn').hidden = true;
  i.hidden = false;
  i.focus();
}
function closeGoto() {
  $('#gotoInput').hidden = true;
  $('#gotoBtn').hidden = false;
}
function gotoLine(n) {
  const doc = ed.view.state.doc;
  const line = doc.line(Math.max(1, Math.min(doc.lines, n)));
  ed.goTo(line.from);
  ed.view.focus();
  // the PDF follows (when it is shown)
  if (isTex() && S.pdfOpen && !S.viewBaseline) { followLine = line.number; showLineInPdf(line.number, { quiet: true }); }
}
$('#gotoBtn').onclick = () => S.doc && openGoto();
$('#gotoInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeGoto(); ed.view.focus(); }
  if (e.key === 'Enter') {
    e.preventDefault();
    const n = parseInt($('#gotoInput').value, 10);
    closeGoto();
    if (Number.isFinite(n)) gotoLine(n);
  }
});
$('#gotoInput').addEventListener('blur', () => setTimeout(closeGoto, 100));

// ---------------- LaTeX: compile to PDF ----------------
// Page color of the LaTeX view (the paper look): dark by default, light on request; remembered in this browser.
function renderPaperTheme() {
  $('#editorHost').classList.toggle('paper-dark', S.paperDark);
  $('#paperTheme').textContent = S.paperDark ? '☾ Dark page' : '☀ Light page';
}
$('#paperTheme').onclick = () => {
  S.paperDark = !S.paperDark;
  try { localStorage.setItem('mds-paper', S.paperDark ? 'dark' : 'light'); } catch {}
  renderPaperTheme();
};
renderPaperTheme();
function renderTexControls() {
  const tex = isTex();
  $('#boxWrap').hidden = tex;
  $('#texControls').hidden = !tex;
  const vm = !S.pdfOpen ? 'text' : S.pdfOnly ? 'pdf' : 'both';
  document.querySelectorAll('#viewMode button').forEach((b) => b.classList.toggle('on', b.dataset.vm === vm));
  $('#pdfPane').hidden = !(tex && S.pdfOpen);
  $('#workspace').classList.toggle('with-pdf', tex && S.pdfOpen);
  $('#workspace').classList.toggle('pdf-only', tex && S.pdfOpen && S.pdfOnly);
  if (!tex) $('#texErrors').hidden = true;
  renderPdfHead();
}
// The PDF with changes needs a baseline somewhere in the project (included files use their own baselines).
const projectHasBaseline = () => S.files.some((f) => f.name.endsWith('.tex') && f.baselineHash);
const pdfVariant = () => (S.pdfVariant === 'diff' && projectHasBaseline() ? 'diff' : 'clean');
function renderPdfHead() {
  const has = projectHasBaseline();
  const v = pdfVariant();
  document.querySelectorAll('#pdfVariant button').forEach((b) => b.classList.toggle('on', b.dataset.pv === v));
  const diffBtn = $('#pdfVariant [data-pv=diff]');
  diffBtn.disabled = !has;
  diffBtn.title = has
    ? 'The paper with every change since the baseline marked: additions in blue, deletions struck through in red (uses latexdiff)'
    : 'Set a baseline first (⇆ next to + under Files) to get a PDF with the changes';
  $('#pdfVariant').hidden = S.viewBaseline;
  $('#pdfWhat').textContent = S.viewBaseline ? 'Baseline PDF (read-only view)' : v === 'diff' ? 'Changes since the baseline' : '';
}
$('#pdfVariant').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled || b.dataset.pv === S.pdfVariant) return;
  S.pdfVariant = b.dataset.pv;
  S.lastCompile = null;
  S.pdfShown = null;
  renderPdfHead();
  if (!S.pdfOpen) setViewMode('both');
  compile();
});
// Text only / text and PDF side by side / PDF only (remembered in this browser).
function setViewMode(vm) {
  S.pdfOpen = vm !== 'text';
  S.pdfOnly = vm === 'pdf';
  try { localStorage.setItem('mds-pdf', vm === 'text' ? '0' : vm === 'pdf' ? 'only' : '1'); } catch {}
  renderTexControls();
  if (S.pdfOpen && !(S.lastCompile && S.lastCompile.pdf)) compile();
}
$('#viewMode').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) setViewMode(b.dataset.vm);
});
$('#compileBtn').onclick = () => compile({ force: true });

// ---------- the PDF pane: pdf.js viewer + SyncTeX (double-click the PDF -> text; Find cursor -> PDF) ----------
// pdfview.js is a module and loads after this script: wait for it when needed.
const viewerReady = new Promise((resolve) => {
  if (window.PdfView) return resolve();
  window.addEventListener('pdfview-ready', resolve, { once: true });
});
async function viewer() {
  await viewerReady;
  if (!S.pv) S.pv = PdfView.create($('#pdfView'), { onDblClick: pdfToSource, onSearch: showPdfFindCount, onLink: followPdfLink });
  return S.pv;
}
async function showPdf(url) {
  const v = await viewer();
  try {
    await v.load(url);
    $('#pdfEmpty').hidden = true;
  } catch (e) { toast(`Could not show the PDF: ${e.message}`, 6000); }
}
const synctexUrl = (q) => `${P()}/synctex?pdf=${enc(S.lastCompile.pdf)}&${new URLSearchParams(q)}`;
// Double-click in the PDF: open the file at that line (in the baseline PDF: the baseline's text).
// A link in the PDF was followed: with the text shown too, move the text to the same place (quietly).
function followPdfLink(page, x, y) {
  if (!S.pdfOnly && isTex()) pdfToSource(page, x, y, { quiet: true });
}
async function pdfToSource(page, x, y, { quiet = false } = {}) {
  if (!S.lastCompile || !S.lastCompile.pdf) return;
  if (S.pdfOnly) setViewMode('both'); // show the text to jump to
  let r;
  try { r = await api('GET', synctexUrl({ page, x: x.toFixed(2), y: y.toFixed(2) })); }
  catch (e) { return quiet || toast(e.status === 404 ? 'No text found at that spot.' : e.message); }
  const keep = S.lastCompile;
  if (r.file !== S.file) {
    await openFile(r.file, { compileNow: false });
    S.lastCompile = keep; // the PDF shown is still the same one
  }
  const wantBase = r.variant === 'baseline';
  if (wantBase !== S.viewBaseline && S.doc && S.doc.baseline) {
    S.viewBaseline = wantBase;
    if (wantBase) showBaselineText(); else await loadFile();
  }
  const doc = ed.view.state.doc;
  const l = doc.line(Math.min(doc.lines, Math.max(1, r.line)));
  ed.select(l.from, l.to);
  ed.scrollTo(l.from);
  ed.focus();
}
// "Find cursor": show where the line with the cursor is in the PDF.
async function sourceToPdf() {
  if (!S.lastCompile || !S.lastCompile.pdf) return toast('Compile the PDF first.');
  showLineInPdf(ed.view.state.doc.lineAt(ed.getSelection().from).number);
}
// The PDF follows your cursor: when you move it to another line (click or keys), that line is shown and
// highlighted in the PDF. Only your own moves count, not reloads from Claude's edits.
let followLine = 0, followT = 0;
function followCursorInPdf() {
  if (!isTex() || !S.pdfOpen || S.viewBaseline || !S.lastCompile || !S.lastCompile.pdf) return;
  const line = ed.view.state.doc.lineAt(ed.getSelection().from).number;
  if (line === followLine) return;
  followLine = line;
  clearTimeout(followT);
  followT = setTimeout(() => showLineInPdf(line, { quiet: true }), 250);
}
$('#editorHost').addEventListener('mouseup', () => setTimeout(followCursorInPdf, 0));
$('#editorHost').addEventListener('keyup', () => followCursorInPdf());
// Scroll the PDF to a line of the current file (SyncTeX) and flash a marker there.
// quiet: no messages when it can't (used to follow Claude's changes while stepping through them).
async function showLineInPdf(line, { quiet = false } = {}) {
  if (!S.lastCompile || !S.lastCompile.pdf) return quiet || toast('Compile the PDF first.');
  let r;
  try { r = await api('GET', synctexUrl({ file: S.file, line })); }
  catch (e) { return quiet || toast(e.status === 404 ? 'That part of the text is not in this PDF.' : e.message); }
  const v = await viewer();
  if (!v.show(r.page, r.y, r.x) && !quiet) toast('Recompile to update the PDF.');
}
$('#pdfSync').onmousedown = (e) => e.preventDefault(); // keep the editor's cursor
$('#pdfSync').onclick = () => sourceToPdf();
$('#pdfZoomIn').onclick = async () => (await viewer()).setZoom((S.pv.zoom || 1) * 1.2);
$('#pdfZoomOut').onclick = async () => (await viewer()).setZoom((S.pv.zoom || 1) / 1.2);
// ⤓ Download: download the PDF that is shown (clean, with changes, or the baseline's).
$('#pdfDownload').onclick = () => {
  if (!S.pdfShown) return toast('Compile the PDF first.');
  const a = document.createElement('a');
  a.href = S.pdfShown.url;
  a.download = S.pdfShown.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
};

// Search in the PDF: a bar under the PDF header. ⌘F opens it instead of the document search when the last
// click was in the PDF pane. Matches stay highlighted (and are found again) when the PDF recompiles.
let pdfFindT = 0;
function openPdfFind() {
  if (!S.pdfOpen || $('#pdfPane').hidden) return false;
  $('#pdfFindBar').hidden = false;
  $('#pdfFindBtn').classList.add('on');
  const i = $('#pdfFindInput');
  i.focus();
  i.select();
  if (i.value.trim()) runPdfFind();
  return true;
}
function closePdfFind() {
  clearTimeout(pdfFindT);
  pdfFindT = 0;
  $('#pdfFindBar').hidden = true;
  $('#pdfFindBtn').classList.remove('on');
  if (S.pv) S.pv.clearSearch();
  showPdfFindCount();
}
async function runPdfFind() {
  clearTimeout(pdfFindT);
  pdfFindT = 0;
  const v = await viewer();
  if (!v.loaded) return toast('Compile the PDF first.');
  if ((await v.search($('#pdfFindInput').value)) != null) showPdfFindCount();
}
function showPdfFindCount() {
  const v = S.pv, q = $('#pdfFindInput').value.trim(), n = v && !$('#pdfFindBar').hidden && q ? v.hits.length : -1;
  $('#pdfFindCount').textContent = n < 0 ? '' : n ? `${v.cur + 1} / ${n}` : 'No matches';
  $('#pdfFindBar').classList.toggle('none', n === 0);
}
async function pdfFindStep(dir) {
  if (pdfFindT || !S.pv || normalizeQuery($('#pdfFindInput').value) !== S.pv.query) return runPdfFind();
  S.pv.step(dir);
  showPdfFindCount();
}
const normalizeQuery = (q) => q.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
$('#pdfFindBtn').onclick = () => ($('#pdfFindBar').hidden ? openPdfFind() : closePdfFind());
$('#pdfFindClose').onclick = closePdfFind;
$('#pdfFindNext').onclick = () => pdfFindStep(1);
$('#pdfFindPrev').onclick = () => pdfFindStep(-1);
$('#pdfFindInput').addEventListener('input', () => { clearTimeout(pdfFindT); pdfFindT = setTimeout(runPdfFind, 200); });
$('#pdfFindInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); pdfFindStep(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); closePdfFind(); }
});
document.addEventListener('mousedown', (e) => { S.pdfFocus = !!e.target.closest('#pdfPane'); }, true);
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 'f') return;
  if (!S.pdfFocus || !openPdfFind()) return;
  e.preventDefault();
  e.stopPropagation(); // before the editor's own ⌘F
}, true);
function scheduleCompile() {
  if (!isTex() || !S.pdfOpen) return;
  clearTimeout(S.compileT);
  S.compileT = setTimeout(compile, 1200);
}
// Keep the PDF up to date: whenever the LaTeX text differs from what was last compiled (your edits once saved,
// Claude's edits, accepted or rejected changes, another variant), recompile. Checked every few seconds, also
// with the PDF pane closed; an unchanged text costs nothing (the server hands back the PDF it already has).
const AUTO_COMPILE_MS = 4000;
const compileKey = () => `${S.project}\n${S.file}\n${S.viewBaseline ? 'baseline' : pdfVariant()}\n${S.doc ? S.doc.hash : ''}`;
setInterval(() => {
  if (!isTex() || !S.doc || S.compiling || S.dirty || S.saving) return; // typing: wait until it is saved
  if (compileKey() !== S.compiledKey) compile();
}, AUTO_COMPILE_MS);
// force: compile even if nothing changed (the ▶ Compile PDF button). Otherwise the server hands back the
// PDF it already has when nothing changed, e.g. when switching between Clean and With changes.
async function compile({ force = false } = {}) {
  if (!isTex()) return;
  if (S.compiling) { S.compileAgain = true; S.compileForce = S.compileForce || force; return; }
  await flushSave();
  S.compiling = true;
  const file = S.file;
  // only say "Compiling…" if it takes a moment (an up-to-date PDF comes back at once)
  const busyT = setTimeout(() => { $('#compileState').textContent = 'Compiling…'; $('#compileState').className = 'busy'; }, 150);
  try {
    const asBaseline = S.viewBaseline;
    const variant = asBaseline ? 'baseline' : pdfVariant();
    const key = compileKey();
    const r = await api('POST', `${F()}/compile?variant=${variant}${force ? '&force=1' : ''}`);
    if (S.file !== file || variant !== (S.viewBaseline ? 'baseline' : pdfVariant())) return;
    S.compiledKey = key; // also after errors: the next change (not this text again) triggers the next compile
    S.lastCompile = r;
    const nErr = r.errors.filter((e) => e.kind === 'error').length;
    const nWarn = r.errors.length - nErr;
    $('#compileState').className = r.ok ? 'ok' : 'bad';
    $('#compileState').textContent = r.ok
      ? `${r.root && r.root !== file ? `${esc(r.root)} · ` : ''}${asBaseline ? `${esc(S.doc.baseline.label)} · ` : variant === 'diff' ? 'With changes · ' : ''}PDF ready · ${r.cached ? 'up to date' : `${(r.ms / 1000).toFixed(1)}s`}${nWarn ? ` · ${nWarn} warning${nWarn > 1 ? 's' : ''}` : ''}${S.reviewing && !asBaseline ? ' · includes unreviewed changes' : ''}`
      : `${r.root && r.root !== file ? `${esc(r.root)} · ` : ''}${nErr || 1} error${nErr > 1 ? 's' : ''}${r.stale ? ' · showing last good PDF' : ''}`;
    $('#compileState').title = r.root && r.root !== file ? `${file} is part of ${r.root}, so ${r.root} was compiled` : '';
    renderTexErrors(r);
    if (r.pdf) {
      const url = `${P()}/pdf/${enc(r.pdf)}?t=${Date.now()}`;
      showPdf(url);
      $('#compileState').dataset.url = url;
      // What ⤓ Download saves: the PDF shown, named after the file and the variant (main.pdf, main-with-changes.pdf, …).
      const stem = r.pdf.replace(/^.*\//, '').replace(/\.pdf$/i, '');
      const tag = asBaseline ? `-${(S.doc.baseline.label || 'baseline').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'baseline'}` : variant === 'diff' ? '-with-changes' : '';
      S.pdfShown = { url, name: `${stem}${tag}.pdf` };
    }
  } catch (e) {
    $('#compileState').className = 'bad';
    $('#compileState').textContent = 'Compile failed';
    toast(e.message);
  } finally {
    clearTimeout(busyT);
    S.compiling = false;
    if (S.compileAgain) { const f = S.compileForce; S.compileAgain = false; S.compileForce = false; compile({ force: f }); }
  }
}
function renderTexErrors(r) {
  const box = $('#texErrors');
  // Errors of a failed compile open in full. Warnings of a good compile are one collapsed line
  // ("▸ 2 warnings") that opens like a dropdown and stays open or closed across recompiles.
  if (!r.errors.length) { box.hidden = true; return; }
  box.hidden = false;
  const warnOnly = r.ok, open = !warnOnly || S.texWarnOpen;
  box.classList.toggle('collapsed', !open);
  const n = r.errors.length;
  box.innerHTML = `<div class="te-head">${warnOnly
      ? `<button class="ghost te-toggle" data-act="toggle">${open ? '▾' : '▸'} ${n} warning${n > 1 ? 's' : ''}</button><span class="spacer"></span>`
      : '<b>LaTeX errors</b>'}
      ${open ? '<button class="ghost" data-act="output">Show output</button>' : ''}${warnOnly ? '' : '<button class="ghost" data-act="close">✕</button>'}</div>` +
    (open ? r.errors : []).map((e) => {
      const ef = e.file ? e.file.replace(/^\.\//, '') : r.root || S.file;
      const here = ef === S.file;
      const target = e.line ? (here ? `data-line="${e.line}"` : S.files.some((x) => x.name === ef) ? `data-file="${esc(ef)}" data-line="${e.line}"` : '') : '';
      const where = e.line ? `<span class="te-line">${here ? '' : esc(ef) + ' '}line ${e.line}</span>` : '';
      return `<div class="te-row ${e.kind}" ${target}><span class="te-kind">${e.kind}</span>${where}<span>${esc(e.message)}</span></div>`;
    }).join('') +
    (open ? `<pre class="te-output" hidden>${esc(r.output || '')}</pre>` : '');
}
$('#texErrors').addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (act === 'close') return ($('#texErrors').hidden = true);
  if (act === 'toggle') { S.texWarnOpen = !S.texWarnOpen; return S.lastCompile && renderTexErrors(S.lastCompile); }
  if (act === 'output') { const o = $('#texErrors .te-output'); o.hidden = !o.hidden; return; }
  const row = e.target.closest('[data-line]');
  if (row && row.dataset.file && row.dataset.file !== S.file) {
    const line = +row.dataset.line;
    openFile(row.dataset.file).then(() => {
      const doc = ed.view.state.doc;
      const n = Math.min(doc.lines, line);
      ed.select(doc.line(n).from, doc.line(n).to);
      ed.focus();
    });
    return;
  }
  if (row) {
    const doc = ed.view.state.doc;
    const n = Math.min(doc.lines, +row.dataset.line);
    ed.select(doc.line(n).from, doc.line(n).to);
    ed.focus();
  }
});
$('#compileState').addEventListener('click', () => {
  const u = $('#compileState').dataset.url;
  if (u) window.open(u, '_blank');
});
function openCommentForm() {
  if (!S.sel) return;
  S.draft = { ...S.sel, file: S.file };
  pop.hidden = true;
  form.querySelector('.cf-quote').textContent = S.sel.quote;
  form.style.left = Math.min(lastMouse.x, innerWidth - 340) + 'px';
  form.style.top = Math.min(lastMouse.y, innerHeight - 200) + 'px';
  form.hidden = false;
  const ta = form.querySelector('textarea');
  ta.value = '';
  ta.focus();
  renderHighlights();
}
form.addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (act === 'cancel') hideCommentUI();
  if (act === 'send') sendComment();
});
form.querySelector('textarea').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendComment();
  if (e.key === 'Escape') hideCommentUI();
});
async function sendComment() {
  const text = form.querySelector('textarea').value.trim();
  if (!text || !S.draft) return;
  await flushSave();
  const src = ed.getDoc();
  // The text may have moved (e.g. Claude edited the file while the comment was being written): find it again.
  const a = anchor(S.draft, src) || { start: S.draft.start, end: S.draft.end };
  const { start, end } = a, quote = S.draft.quote;
  try {
    await api('POST', `${P()}/requests`, {
      type: 'comment', file: S.file, text, quote, start, end, line: lineOf(src, start),
      prefix: src.slice(Math.max(0, start - 200), start), suffix: src.slice(end, end + 200),
    });
    hideCommentUI();
    S.sel = null;
    S.draft = null;
    toast(S.watch.state === 'off' ? 'Comment saved. No chat is watching this project yet.' : 'Comment sent to Claude.');
    refreshState();
  } catch (e) {
    toast(e.message);
  }
}

// ---------------- smart search: describe what to find, Claude finds the places ----------------
// The prompt goes to the watching chat as a 'search' request; it answers with a list of quotes from the file
// (cli.js results). The bar then steps through them: each is selected in the editor and shown in the PDF.
S.smart = null; // { id, results: [{quote, why, line}] | null, k }
function openSmartBar() {
  $('#smartBar').hidden = false;
  $('#smartBtn').classList.add('on');
  $('#smartInput').focus();
  $('#smartInput').select();
}
function closeSmartBar() {
  S.smartHit = null;
  renderHighlights();
  $('#smartBar').hidden = true;
  $('#smartBtn').classList.remove('on');
}
function renderSmart() {
  const sm = S.smart, n = sm && sm.results ? sm.results.length : 0;
  $('#smartNav').hidden = !n;
  $('#smartPos').textContent = n ? `${sm.k + 1} / ${n}` : '';
  $('#smartWhy').textContent = n ? sm.results[sm.k].why || '' : '';
  const st = $('#smartStatus');
  st.className = sm && !sm.results ? 'busy' : '';
  st.textContent = !sm ? '' : !sm.results
    ? (S.watch.state === 'off' ? 'Waiting — no Claude chat is watching this project.' : 'Claude is searching…')
    : n ? '' : 'Nothing found.';
}
async function runSmartSearch() {
  const text = $('#smartInput').value.trim();
  if (!text || !S.project || !S.file) return;
  await flushSave();
  try {
    const r = await api('POST', `${P()}/requests`, { type: 'search', file: S.file, text });
    S.smart = { id: r.id, results: null, k: 0 };
    renderSmart();
    refreshState();
  } catch (e) { toast(e.message); }
}
function checkSmartResults() {
  const sm = S.smart;
  if (!sm || sm.results) return renderSmart();
  const r = S.requests.find((x) => x.id === sm.id);
  if (!r) { S.smart = null; return renderSmart(); }
  if (r.status !== 'done') return renderSmart();
  sm.results = r.results || [];
  renderSmart();
  if (sm.results.length && r.file === S.file) goSmart(0);
}
// Where a result is in the text now: the occurrence of its quote nearest to the line Claude reported.
function locateResult(x) {
  const text = ed.getDoc();
  let best = null;
  for (let i = text.indexOf(x.quote); i !== -1; i = text.indexOf(x.quote, i + 1)) {
    const line = text.slice(0, i).split('\n').length;
    const d = x.line ? Math.abs(line - x.line) : 0;
    if (!best || d < best.d) best = { from: i, to: i + x.quote.length, line, d };
  }
  return best;
}
function goSmart(k) {
  const sm = S.smart;
  if (!sm || !sm.results || !sm.results.length) return;
  sm.k = (k + sm.results.length) % sm.results.length;
  renderSmart();
  const x = sm.results[sm.k];
  const at = locateResult(x);
  if (!at) { S.smartHit = null; renderHighlights(); return toast('That passage is no longer in the text.'); }
  S.smartHit = { file: S.file, from: at.from, to: at.to };
  renderHighlights();
  ed.select(at.from, at.from);
  ed.scrollTo(at.from);
  // Line heights of a long rendered document are only estimates until measured: scroll once more after layout.
  setTimeout(() => { if (S.smartHit && S.smartHit.from === at.from) ed.scrollTo(at.from); }, 250);
  if (isTex() && S.pdfOpen && !S.viewBaseline) showLineInPdf(at.line, { quiet: true });
}
async function openSmartResults(id, k = 0) {
  const r = S.requests.find((x) => x.id === id);
  if (!r) return;
  if (r.file && r.file !== S.file) await openFile(r.file);
  S.smart = { id, results: r.results || [], k: 0 };
  $('#smartInput').value = r.prompt || '';
  openSmartBar();
  goSmart(k);
}
$('#smartBtn').onclick = () => ($('#smartBar').hidden ? openSmartBar() : closeSmartBar());
$('#smartGo').onclick = runSmartSearch;
$('#smartClose').onclick = closeSmartBar;
$('#smartNext').onclick = () => S.smart && goSmart(S.smart.k + 1);
$('#smartPrev').onclick = () => S.smart && goSmart(S.smart.k - 1);
$('#smartInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runSmartSearch(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeSmartBar(); }
});

// Auto-accept Claude's edits: a per-project, per-browser choice, off unless switched on.
const autoAcceptKey = () => `mds-autoaccept:${S.project}`;
function autoAcceptOn() {
  try { return !!S.project && localStorage.getItem(autoAcceptKey()) === '1'; } catch { return false; }
}
function renderAutoAccept() { $('#autoAccept').checked = autoAcceptOn(); }
$('#autoAccept').onchange = async () => {
  const on = $('#autoAccept').checked;
  try { localStorage.setItem(autoAcceptKey(), on ? '1' : '0'); } catch {}
  if (on && S.reviewing) {
    const n = S.units.length;
    if (!confirm(`Auto-accept is on for ${S.project}. Accept the ${n} change${n > 1 ? 's' : ''} Claude made that you haven't reviewed yet?`)) return;
    S.autoAccepting = true;
    try { await resolveHunk(-1, true); } finally { S.autoAccepting = false; }
  }
};

async function sendAsk() {
  const ta = $('#askText');
  const text = ta.value.trim();
  if (!text || !S.project) return;
  await flushSave();
  try {
    await api('POST', `${P()}/requests`, { type: 'request', file: S.file, text });
    ta.value = '';
    toast(S.watch.state === 'off' ? 'Request saved. No chat is watching this project yet.' : 'Request sent to Claude.');
    refreshState();
  } catch (e) {
    toast(e.message);
  }
}
$('#askSend').onclick = sendAsk;
$('#askText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendAsk();
});

// ---------------- requests panel interactions ----------------
$('#requestList').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.dataset.del) {
    await api('DELETE', `${P()}/requests/${t.dataset.del}`).catch((x) => toast(x.message));
    return refreshState();
  }
  if (t.dataset.read) {
    await api('POST', `${P()}/requests/${t.dataset.read}`, { status: 'read' }).catch((x) => toast(x.message));
    return refreshState();
  }
  if (t.dataset.reply) {
    S.replyTo = t.dataset.reply;
    renderRequests();
    const ta = document.querySelector('.replybox textarea');
    if (ta) ta.focus();
    return;
  }
  if (t.dataset.cancelreply) { S.replyTo = null; return renderRequests(); }
  const sr = t.closest('[data-sres]');
  if (sr) return openSmartResults(sr.dataset.sres, +sr.dataset.k);
  if (t.dataset.sendreply) return sendReply();
  const j = t.closest('[data-jump]');
  if (j && !S.reviewing && !S.viewBaseline) {
    const r = S.requests.find((x) => x.id === j.dataset.jump);
    const a = r && anchor(r, ed.getDoc());
    if (!a) return;
    ed.select(a.start, a.end);
    ed.focus();
  }
});
$('#requestList').addEventListener('mouseover', (e) => {
  const c = e.target.closest('.req');
  const id = c ? c.dataset.id : null;
  if (id !== S.hotReq) { S.hotReq = id; renderHighlights(); }
});
$('#requestList').addEventListener('keydown', (e) => {
  if (e.target.closest('.replybox') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendReply();
});
$('#showDone').onchange = renderRequests;

async function sendReply() {
  const ta = document.querySelector('.replybox textarea');
  const text = ta && ta.value.trim();
  const m = S.requests.find((r) => r.id === S.replyTo);
  if (!text || !m) return;
  try {
    await api('POST', `${P()}/requests`, { type: 'request', file: m.file || S.file, text, replyTo: m.id });
    S.replyTo = null;
    toast(S.watch.state === 'off' ? 'Reply saved. No chat is watching this project yet.' : 'Reply sent to Claude.');
    refreshState();
  } catch (x) {
    toast(x.message);
  }
}

// Let the user know when Claude sends a new message.
const seenMsgs = new Set();
let msgsPrimed = false;
function notifyMessages() {
  const unread = S.requests.filter((r) => r.type === 'message' && r.status === 'unread');
  const fresh = unread.filter((r) => !seenMsgs.has(r.id));
  fresh.forEach((r) => seenMsgs.add(r.id));
  if (msgsPrimed && fresh.length) toast(`💬 Claude: ${fresh[fresh.length - 1].text.slice(0, 140)}`, 7000);
  msgsPrimed = true;
  const name = S.project ? `Editor: ${S.project}` : 'Paper Editor';
  document.title = unread.length ? `(${unread.length}) ${name}` : name;
}

// ---------------- figures: paste or drop images / PDFs into the editor ----------------
const FIG_TYPE = /^image\/(png|jpe?g|gif|webp|svg\+xml)$|^application\/pdf$/;
const figFiles = (list) => [...(list || [])].filter((f) => FIG_TYPE.test(f.type));
async function addFigures(files, pos) {
  if (!S.doc) return;
  if (S.viewBaseline) return toast('This is the baseline (read-only). Switch to “Current” to edit.');
  if (S.reviewing) return toast('Review Claude\'s suggested changes before adding figures.');
  if (S.editMode === 'instruct') return toast('Switch to Edit or Suggest to add figures.');
  const snippets = [];
  for (const f of files) {
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/pdf': 'pdf' }[f.type];
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const name = f.name && !/^image\.\w+$/.test(f.name) ? f.name : `figure-${stamp}.${ext}`;
    try {
      const r = await fetch(`${P()}/upload?name=${enc(name)}`, { method: 'POST', body: f });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Upload failed');
      snippets.push(isTex()
        ? `\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{${j.path}}\n  \\caption{}\n\\end{figure}`
        : `![](${j.path})`);
    } catch (e) { toast(e.message, 6000); }
  }
  if (!snippets.length) return;
  const v = ed.view;
  const at = pos != null ? pos : v.state.selection.main.head;
  const line = v.state.doc.lineAt(at);
  const insert = (at === line.from ? '' : '\n\n') + snippets.join('\n\n') + (at === line.to ? '\n' : '\n\n');
  v.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: 'input.paste', scrollIntoView: true });
  v.focus();
  toast(`Added ${snippets.length} figure${snippets.length > 1 ? 's' : ''} to figures/.`);
}
$('#editorHost').addEventListener('paste', (e) => {
  const files = figFiles(e.clipboardData && e.clipboardData.files);
  if (!files.length) return;
  e.preventDefault();
  e.stopPropagation();
  addFigures(files);
}, true);
$('#editorHost').addEventListener('dragover', (e) => {
  if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault();
}, true);
$('#editorHost').addEventListener('drop', (e) => {
  const files = figFiles(e.dataTransfer && e.dataTransfer.files);
  if (!files.length) return;
  e.preventDefault();
  e.stopPropagation();
  addFigures(files, ed.view.posAtCoords({ x: e.clientX, y: e.clientY }));
}, true);

// ---------------- sidebar ----------------
$('#projectList').onclick = (e) => {
  const li = e.target.closest('li');
  if (li && li.dataset.p !== S.project) openProject(li.dataset.p);
};
$('#fileList').onclick = (e) => {
  const li = e.target.closest('li');
  if (li && e.target.closest('.fdel')) return deleteFile(li.dataset.f);
  if (li && !S.renaming && li.dataset.f !== S.file) openFile(li.dataset.f);
};
// ---------------- ☁ Remote access (server: remote.js) ----------------
const remoteDlg = $('#remoteDlg');
let remoteSt = null;
const REPO_URL = 'https://github.com/yuvaldag/paper-editor';
function remotePrompt(st, proj) {
  return `Clone ${REPO_URL} (if it isn't here yet) and help me with my paper project "${proj}" through my paper editor, which runs on my computer.
Read paper-editor/CLAUDE.md for the protocol. Connect to my editor once with:
  node paper-editor/app/cli.js connect ${st.url} ${st.token}
then watch the project (run it in the background, as CLAUDE.md says):
  node paper-editor/app/cli.js watch "${proj}"
Edit only the copies of the project's files that the watch output points to; your edits reach me as tracked changes.
If the watch command gets stopped (time limits, the session pausing), don't restart it on your own: tell me, and I'll message you when I need you.`;
}
function renderRemote() {
  const st = remoteSt || {};
  $('#remoteBtn').classList.toggle('on', !!st.running);
  $('#remoteBtn').title = st.running ? `Remote access is on: ${st.url}` : 'Remote access: let a Claude Code session on another computer (e.g. in the cloud) watch your projects';
  if (!remoteDlg.open) return;
  const el = $('#remoteState');
  if (!st.installed) el.innerHTML = 'cloudflared is not installed. Install it with <code>brew install cloudflared</code>, then try again.';
  else if (st.starting) el.textContent = 'Starting…';
  else if (st.running) el.innerHTML = `<b class="on">● On</b> since ${new Date(st.startedAt).toLocaleTimeString()} · <code>${esc(st.url)}</code>`;
  else el.innerHTML = st.error ? `Off · <span class="muted">${esc(st.error)}</span>` : 'Off';
  $('#remoteInfo').hidden = !st.running;
  $('#remoteStop').hidden = $('#remoteCopy').hidden = !st.running;
  $('#remoteStart').hidden = !!st.running;
  $('#remoteStart').disabled = !!st.starting;
  if (st.running) {
    const sel = $('#remoteProject');
    const names = S.projects ? S.projects.map((x) => x.name) : [];
    if (sel.options.length !== names.length) sel.innerHTML = names.map((n) => `<option>${esc(n)}</option>`).join('');
    if (!sel.dataset.touched && S.project) sel.value = S.project;
    $('#remotePrompt').value = remotePrompt(st, sel.value || S.project || '<project>');
  }
}
async function refreshRemote() {
  try { remoteSt = await api('GET', '/api/tunnel'); } catch {}
  renderRemote();
}
$('#remoteBtn').onclick = async () => { remoteDlg.showModal(); await refreshRemote(); };
$('#remoteProject').onchange = () => { $('#remoteProject').dataset.touched = '1'; renderRemote(); };
$('#remoteStart').onclick = async () => {
  remoteSt = { ...(remoteSt || {}), starting: true, installed: true };
  renderRemote();
  try { remoteSt = await api('POST', '/api/tunnel/start'); } catch (x) { toast(x.message, 7000); await refreshRemote(); }
  renderRemote();
};
$('#remoteStop').onclick = async () => {
  if (!confirm('Stop remote access? The remote chat loses its connection; the next start gives a new address and token.')) return;
  try { remoteSt = await api('POST', '/api/tunnel/stop'); } catch (x) { toast(x.message); }
  renderRemote();
};
$('#remoteCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#remotePrompt').value); toast('Copied. Paste it into the remote Claude Code session.'); }
  catch { $('#remotePrompt').select(); document.execCommand('copy'); toast('Copied.'); }
};
refreshRemote();

// ---------------- panes: show / hide and drag to resize (remembered in this browser) ----------------
const LAYOUT_KEY = 'mds-layout';
const layout = (() => {
  const d = { side: null, comments: null, pdf: 50, sideOpen: true, commentsOpen: true };
  try { return { ...d, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') }; } catch { return d; }
})();
function applyLayout(save = true) {
  const app = $('#app');
  app.classList.toggle('no-side', !layout.sideOpen);
  app.classList.toggle('no-comments', !layout.commentsOpen);
  if (layout.side) app.style.setProperty('--side-w', layout.side + 'px'); else app.style.removeProperty('--side-w');
  if (layout.comments) app.style.setProperty('--comments-w', layout.comments + 'px'); else app.style.removeProperty('--comments-w');
  $('#workspace').style.setProperty('--pdf-w', layout.pdf + '%');
  $('#sideToggle').classList.toggle('on', layout.sideOpen);
  $('#commentsToggle').classList.toggle('on', layout.commentsOpen);
  if (save) try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch {}
}
$('#sideToggle').onclick = () => { layout.sideOpen = !layout.sideOpen; applyLayout(); };
$('#commentsToggle').onclick = () => { layout.commentsOpen = !layout.commentsOpen; applyLayout(); };
$('#sideHide').onclick = () => { layout.sideOpen = false; applyLayout(); };
$('#commentsHide').onclick = () => { layout.commentsOpen = false; applyLayout(); };
// Drag a pane's edge; double-click it to go back to the default size.
function dragResizer(el, onMove, onReset) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    document.body.classList.add('resizing');
    const move = (ev) => { onMove(ev.clientX); applyLayout(false); };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.classList.remove('dragging');
      document.body.classList.remove('resizing');
      applyLayout();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => { onReset(); applyLayout(); });
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
dragResizer($('#sideResizer'), (x) => { layout.side = Math.round(clamp(x, 140, innerWidth * 0.4)); }, () => { layout.side = null; });
dragResizer($('#commentsResizer'), (x) => { layout.comments = Math.round(clamp(innerWidth - x, 200, innerWidth * 0.5)); }, () => { layout.comments = null; });
dragResizer($('#pdfResizer'), (x) => {
  const r = $('#workspace').getBoundingClientRect();
  layout.pdf = Math.round(clamp(((r.right - x) / r.width) * 100, 15, 85) * 10) / 10;
}, () => { layout.pdf = 50; });
applyLayout(false);

// ✕ on a file: delete it (it goes to the project's .collab/trash; the notice offers Undo).
async function deleteFile(f) {
  if (!confirm(`Delete ${f}?\n\nIt is moved to the project's trash (.collab/trash) and can be restored with Undo.${S.git && S.git.remote ? ' The next git sync removes it from the remote too.' : ''}`)) return;
  try {
    if (f === S.file) await flushSave();
    const r = await api('DELETE', `${P()}/file/${enc(f)}`);
    if (f === S.file) await openProject(S.project);
    else { await refreshState(); renderFiles(); }
    toast(`Deleted ${f}.`, 10000, { label: 'Undo', fn: async () => {
      try { await api('POST', `${P()}/file/${enc(f)}/restore`, { trash: r.trash }); await refreshState(); renderFiles(); toast(`Restored ${f}.`); }
      catch (x) { toast(x.message, 6000); }
    } });
  } catch (x) {
    toast(x.message, 6000);
  }
}
// Double-click a file to rename it in place (Enter saves, Esc cancels).
$('#fileList').addEventListener('dblclick', (e) => {
  const li = e.target.closest('li');
  if (!li || S.renaming) return;
  const old = li.dataset.f;
  S.renaming = old;
  li.innerHTML = `<input class="rename" spellcheck="false" value="${esc(old)}">`;
  const input = li.querySelector('input');
  input.focus();
  input.setSelectionRange(0, old.replace(/\.(md|tex)$/, '').length);
  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    const name = input.value.trim();
    if (save && name && name !== old) {
      try {
        if (old === S.file) await flushSave();
        const r = await api('POST', `${P()}/file/${enc(old)}/rename`, { name });
        if (old === S.file) { S.file = r.name; setHash(); }
        toast(`Renamed to ${r.name}`);
      } catch (x) {
        toast(x.message, 6000);
      }
    }
    S.renaming = null;
    S.lastReqJSON = '';
    await refreshState();
    renderFiles();
    renderWatch();
  };
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (ev) => ev.stopPropagation());
});
// ---------------- new project dialog ----------------
const projDlg = $('#projDlg');
const showRows = (dlg, key, on) => dlg.querySelectorAll(`[data-show="${key}"]`).forEach((x) => (x.hidden = !on));
$('#newProject').onclick = () => {
  projDlg.querySelector('form').reset();
  showRows(projDlg, 'clone', false);
  projDlg.showModal();
};
projDlg.addEventListener('change', () => showRows(projDlg, 'clone', projDlg.querySelector('[name=mode]:checked').value === 'clone'));
projDlg.addEventListener('close', async () => {
  if (projDlg.returnValue !== 'ok') return;
  const fd = new FormData(projDlg.querySelector('form'));
  const name = String(fd.get('name') || '').trim(), mode = fd.get('mode'), url = String(fd.get('url') || '').trim();
  if (!name) return;
  if (mode === 'clone' && !url) return toast('Enter the repository URL to clone.');
  if (mode === 'clone') toast('Cloning…', 60000);
  try {
    const r = await api('POST', '/api/projects', { name, git: mode === 'clone' ? url : undefined, initGit: mode === 'local' });
    toast(mode === 'clone' ? 'Repository cloned.' : 'Project created.');
    S.projects = await api('GET', '/api/projects');
    openProject(r.name);
  } catch (e) { toast(e.message, 8000); }
});

// ---------------- git ----------------
function shortRemote(u) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](.+?)(?:\.git)?$/i.exec(u);
  return m ? `${m[1].replace(/^www\./, '')}/${m[2]}` : u;
}
function renderGit() {
  const g = S.git, el = $('#gitPanel');
  $('#gitTitle').hidden = !S.project;
  if (!S.project) { el.innerHTML = ''; return; }
  if (!g) { el.innerHTML = '<div class="git-line muted">Checking…</div>'; return; }
  if (!g.enabled) {
    el.innerHTML = `<div class="git-line muted">Not under version control.</div>
      <div class="git-actions"><button data-git="init">Create local repo</button><button data-git="settings">Connect remote…</button></div>`;
    return;
  }
  let st;
  if (g.syncing) st = '<span class="busy">⟳ Syncing…</span>';
  else if (g.conflict) st = '<span class="bad">⚠ Merge conflict</span>';
  else if (g.lastError) st = '<span class="bad">✕ Last sync failed</span>';
  else if (g.changed) st = `${g.changed} change${g.changed > 1 ? 's' : ''} not synced`;
  else st = g.lastSync ? `<span class="good">✓ Synced ${ago(g.lastSync)}</span>` : 'Not synced yet';
  const ab = g.upstream && (g.ahead || g.behind) ? ` · ↑${g.ahead} ↓${g.behind}` : '';
  el.innerHTML = `<div class="git-line" title="${esc(g.remote || '')}">⎇ <b>${esc(g.branch)}</b> · ${g.remote ? esc(shortRemote(g.remote)) : '<span class="muted">no remote</span>'}</div>
    <div class="git-line">${st}${ab}</div>
    ${g.lastError && !g.syncing ? `<div class="git-err">${esc(g.lastError)}</div>` : ''}
    <div class="git-actions"><button data-git="sync" ${g.syncing || g.conflict ? 'disabled' : ''}>${g.remote ? 'Sync now' : 'Commit now'}</button>
      ${g.remote ? `<label class="small"><input type="checkbox" data-git="auto" ${g.auto ? 'checked' : ''}> Auto-sync</label>` : ''}</div>
    ${g.auto && g.paused ? '<div class="git-line muted">Auto-sync paused after a cancelled merge. Click Sync to resume.</div>' : ''}
    ${!g.author ? '<div class="git-line muted">Commits use a placeholder author — set yours in ⚙.</div>' : ''}`;
}
async function gitAction(action, body = {}) {
  const r = await api('POST', `${P()}/git`, { action, ...body });
  S.git = r.status;
  renderGit();
  renderMerge();
  return r.result;
}
async function runSync() {
  await flushSave();
  if (S.git) { S.git.syncing = true; renderGit(); }
  try {
    const r = await gitAction('sync');
    if (r.state === 'ok') toast(r.merged ? 'Synced — pulled remote changes.' : r.pushed ? 'Synced — pushed your changes.' : r.message || 'Already in sync.');
    else toast(r.message || r.state, 8000);
  } catch (e) { toast(e.message, 8000); }
  refreshState();
}
$('#gitPanel').addEventListener('click', async (e) => {
  const a = e.target.dataset.git;
  if (!a || a === 'auto') return;
  if (a === 'sync') return runSync();
  if (a === 'settings') return openGitDlg();
  if (a === 'init') {
    try { await gitAction('init'); toast('Local repository created.'); } catch (x) { toast(x.message, 8000); }
  }
});
$('#gitPanel').addEventListener('change', async (e) => {
  if (e.target.dataset.git !== 'auto') return;
  try {
    await gitAction('settings', { auto: e.target.checked });
    toast(e.target.checked ? 'Auto-sync on. Claude is only called for merge conflicts.' : 'Auto-sync off.');
  } catch (x) { toast(x.message); }
});

const gitDlg = $('#gitDlg');
function openGitDlg() {
  const g = S.git || {};
  const f = gitDlg.querySelector('form');
  gitDlg.querySelector('.dlg-proj').textContent = S.project;
  f.url.value = g.remote || '';
  f.interval.value = String(g.interval || 120);
  f.authorName.value = (g.author && g.author.name) || '';
  f.authorEmail.value = (g.author && g.author.email) || '';
  showRows(gitDlg, 'norepo', !g.enabled);
  gitDlg.showModal();
}
$('#gitSettingsBtn').onclick = openGitDlg;
gitDlg.addEventListener('click', async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  const f = gitDlg.querySelector('form');
  const btn = e.target;
  btn.disabled = true;
  try {
    if (act === 'init') { await gitAction('init'); toast('Local repository created.'); showRows(gitDlg, 'norepo', false); }
    if (act === 'connect') {
      if (!f.url.value.trim()) return toast('Enter a repository URL.');
      toast('Connecting…', 60000);
      const r = await gitAction('connect', { url: f.url.value.trim() });
      const s = r.sync || {};
      toast(s.state === 'conflict' ? 'Connected — the remote conflicts with local files; Claude will merge them.' : s.state === 'error' ? `Connected, but sync failed: ${s.message}` : 'Connected and synced.', 8000);
      showRows(gitDlg, 'norepo', false);
    }
    if (act === 'author') { await gitAction('author', { name: f.authorName.value, email: f.authorEmail.value }); toast('Author saved for this project.'); }
  } catch (x) { toast(x.message, 8000); }
  finally { btn.disabled = false; refreshState(); }
});
gitDlg.querySelector('[name=interval]').addEventListener('change', (e) => gitAction('settings', { interval: +e.target.value }).catch((x) => toast(x.message)));

function renderMerge() {
  const bar = $('#mergeBar');
  const c = S.git && S.git.conflict;
  if (!c) { bar.hidden = true; return; }
  const req = S.requests.find((r) => r.id === c.requestId);
  const claudeDone = req && req.status === 'done';
  const pend = S.files.filter((f) => c.files.includes(f.name) && f.pending).map((f) => f.name);
  let msg;
  if (!claudeDone)
    msg = req && req.status === 'in_progress' ? 'Claude is merging the two versions…'
      : S.watch.state === 'off' ? `Waiting for Claude — no chat is watching (ask a chat to “watch project ${esc(S.project)}”), or edit the files yourself.`
      : 'Waiting for Claude to pick it up…';
  else if (pend.length) msg = `Claude proposed the merged text — review the suggested changes in ${pend.map(esc).join(', ')}, then approve.`;
  else msg = 'The merged text is ready. Approve to commit the merge and push it.';
  bar.innerHTML = `<span>⚠ <b>Merge conflict</b> with origin/${esc(c.branch)} in ${c.files.map((f) => `<a data-open="${esc(f)}">${esc(f)}</a>`).join(', ')}. ${msg}</span>
    <div class="spacer"></div>
    <button class="danger" data-merge="abort">Cancel merge</button>
    <button class="primary" data-merge="complete" ${pend.length ? 'disabled title="Review the suggested changes first"' : ''}>Approve merge</button>`;
  bar.hidden = false;
}
$('#mergeBar').addEventListener('click', async (e) => {
  const open = e.target.dataset.open;
  if (open && S.files.some((f) => f.name === open)) return openFile(open);
  const act = e.target.dataset.merge;
  if (!act) return;
  const c = S.git.conflict;
  const req = S.requests.find((r) => r.id === c.requestId);
  if (act === 'complete' && !(req && req.status === 'done') && !confirm('Claude has not finished merging. Approve the files as they are now?')) return;
  if (act === 'abort' && !confirm('Cancel the merge? Your local version is kept, the remote changes are not merged, and auto-sync pauses until you sync again.')) return;
  try {
    const r = await gitAction(act);
    if (act === 'complete') toast(r && r.state === 'ok' ? 'Merge approved, committed and pushed.' : `Merge committed. ${r && r.message ? r.message : ''}`, 6000);
    else toast('Merge cancelled.');
  } catch (x) { toast(x.message, 8000); }
  refreshState();
});
$('#newFile').onclick = async () => {
  if (!S.project) return;
  const name = prompt('New file name — end it with .md for markdown or .tex for LaTeX:', 'notes.md');
  if (!name) return;
  try {
    const r = await api('POST', `${P()}/files`, { name: name.trim() });
    await refreshState();
    openFile(r.name);
  } catch (e) { toast(e.message); }
};
window.addEventListener('beforeunload', (e) => {
  if (S.dirty) { save(); e.preventDefault(); }
});
setInterval(() => { if (S.requests.length) { S.lastReqJSON = ''; renderRequests(); } }, 30000);

// ---------------- boot ----------------
(async function boot() {
  setRaw(S.raw);
  setEditMode(S.editMode);
  renderTexControls();
  const { p, f } = readHash();
  try { S.projects = await api('GET', '/api/projects'); } catch {}
  renderProjects();
  const proj = p && S.projects.some((x) => x.name === p) ? p : S.projects[0] && S.projects[0].name;
  if (proj) await openProject(proj, f);
  else renderEmpty();
  poll();
})();
