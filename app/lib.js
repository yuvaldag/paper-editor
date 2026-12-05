'use strict';
// Shared file-based protocol used by both the web server and the chat CLI.
//
// projects/<project>/
//   *.md                      the documents (the "current" text, what Claude edits)
//   .collab/base/<file>.md    last text the user has accepted (diff base for tracked changes)
//   .collab/requests/<id>.json  comments / edit requests sent from the app
//   .collab/watcher.json      heartbeat of the chat watcher script
//   .collab/conflicts/        user text that could not be saved because the file changed underneath
//   .collab/baseline/<file>   optional reference version; the app shows every
//                             change relative to it. .collab/baseline/meta.json: { <file>: {label, source, setAt} }

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS = path.join(ROOT, 'projects');
const PORT = +process.env.MD_STUDIO_PORT || 4477;

const HEARTBEAT_MS = 3000;
const STALE_MS = 12000;
const WORKING_GRACE_MS = 3 * 60 * 1000;
const WORKING_MAX_MS = 60 * 60 * 1000;

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function checkName(n, what = 'name') {
  if (typeof n !== 'string' || !/^[\p{L}\p{N}_\- .]{1,80}$/u.test(n) || n.startsWith('.') || n.trim() !== n)
    throw httpErr(400, `Invalid ${what}: use letters, digits, spaces, "-", "_", "."`);
  return n;
}
function checkFile(f) {
  checkName(f, 'file name');
  if (!/\.(md|tex)$/.test(f)) throw httpErr(400, 'File name must end with .md or .tex');
  return f;
}

const projDir = (p) => path.join(PROJECTS, checkName(p, 'project name'));
const collabDir = (p) => path.join(projDir(p), '.collab');
const reqDir = (p) => path.join(collabDir(p), 'requests');
const watcherFile = (p) => path.join(collabDir(p), 'watcher.json');
const filePath = (p, f) => path.join(projDir(p), checkFile(f));
const basePath = (p, f) => path.join(collabDir(p), 'base', checkFile(f));
const baselinePath = (p, f) => path.join(collabDir(p), 'baseline', checkFile(f));
const baselineMetaFile = (p) => path.join(collabDir(p), 'baseline', 'meta.json');

function exists(p) {
  return fs.existsSync(projDir(p));
}
function requireProject(p) {
  if (!exists(p)) throw httpErr(404, `No project "${p}"`);
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
function readText(f) {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
function readJSON(f, def) {
  const t = readText(f);
  if (t == null) return def;
  try {
    return JSON.parse(t);
  } catch {
    return def;
  }
}
const hash = (s) => crypto.createHash('sha1').update(s ?? '').digest('hex').slice(0, 16);
const newId = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

// ---------- projects & files ----------
function listProjects() {
  fs.mkdirSync(PROJECTS, { recursive: true });
  return fs
    .readdirSync(PROJECTS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
}
function listFiles(p) {
  return fs
    .readdirSync(projDir(p))
    .filter((f) => /\.(md|tex)$/.test(f) && !f.startsWith('.'))
    .sort((a, b) => a.localeCompare(b));
}
function createProject(p) {
  const dir = projDir(p);
  const existed = fs.existsSync(dir);
  fs.mkdirSync(path.join(dir, '.collab', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.collab', 'base'), { recursive: true });
  if (listFiles(p).length === 0) createFile(p, 'main.md', `# ${p}\n\n`);
  return !existed;
}
function createFile(p, f, content = '') {
  const fp = filePath(p, f);
  if (fs.existsSync(fp)) throw httpErr(409, `File "${f}" already exists`);
  atomicWrite(fp, content);
  atomicWrite(basePath(p, f), content);
}
// Rename a document together with its accepted-text copy and the comments that point at it.
function renameFile(p, from, to) {
  checkFile(from);
  checkFile(to);
  if (from === to) return;
  const src = filePath(p, from), dst = filePath(p, to);
  if (!fs.existsSync(src)) throw httpErr(404, `No file "${from}"`);
  if (fs.existsSync(dst) && from.toLowerCase() !== to.toLowerCase()) throw httpErr(409, `A file named "${to}" already exists`);
  fs.renameSync(src, dst);
  const b = basePath(p, from);
  if (fs.existsSync(b)) fs.renameSync(b, basePath(p, to));
  const bl = baselinePath(p, from);
  if (fs.existsSync(bl)) {
    fs.renameSync(bl, baselinePath(p, to));
    const meta = readJSON(baselineMetaFile(p), {});
    if (meta[from]) { meta[to] = meta[from]; delete meta[from]; atomicWrite(baselineMetaFile(p), JSON.stringify(meta, null, 2)); }
  }
  for (const r of listRequests(p)) if (r.file === from) { r.file = to; saveRequest(p, r); }
  const g = readGroups(p, from);
  if (g.length) { saveGroups(p, to, g); saveGroups(p, from, []); }
}
function readDoc(p, f) {
  const current = readText(filePath(p, f));
  if (current == null) throw httpErr(404, `No file "${f}"`);
  let base = readText(basePath(p, f));
  if (base == null) {
    // A file nobody has tracked yet (e.g. created outside the app): treat it as accepted.
    base = current;
    atomicWrite(basePath(p, f), base);
  }
  return { current, base };
}
function writeDoc(p, f, base, current) {
  atomicWrite(filePath(p, f), current);
  atomicWrite(basePath(p, f), base);
}
// Delete a document: it is moved, with its accepted text and baseline copies, to .collab/trash/<stamp>/ so it
// can be restored. Returns the trash folder name.
function deleteFile(p, f) {
  checkFile(f);
  const src = filePath(p, f);
  if (!fs.existsSync(src)) throw httpErr(404, `No file "${f}"`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(collabDir(p), 'trash', stamp);
  for (const [from, sub] of [[src, ''], [basePath(p, f), 'base'], [baselinePath(p, f), 'baseline']]) {
    if (!fs.existsSync(from)) continue;
    const to = path.join(dir, sub, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
  const g = readGroups(p, f);
  if (g.length) { atomicWrite(path.join(dir, 'groups.json'), JSON.stringify(g)); saveGroups(p, f, []); }
  return stamp;
}
// Undo deleteFile.
function restoreFile(p, f, stamp) {
  checkFile(f);
  if (!/^[0-9TZ-]+$/.test(stamp || '')) throw httpErr(400, 'Bad trash entry');
  const dir = path.join(collabDir(p), 'trash', stamp);
  const dst = filePath(p, f);
  if (fs.existsSync(dst)) throw httpErr(409, `A file named "${f}" already exists`);
  if (!fs.existsSync(path.join(dir, f))) throw httpErr(404, 'Nothing to restore');
  for (const [sub, to] of [['', dst], ['base', basePath(p, f)], ['baseline', baselinePath(p, f)]]) {
    const from = path.join(dir, sub, f);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
  const g = readJSON(path.join(dir, 'groups.json'), null);
  if (g) saveGroups(p, f, g);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------- logical change groups (see MDDiff.matchGroups in public/diff.js) ----------
// .collab/groups.json: { <file>: [{ id, label, request, at, hunks: [sig] }] }
require('./public/diff.js');
const MDDiff = globalThis.MDDiff;
const groupsFile = (p) => path.join(collabDir(p), 'groups.json');
function readGroups(p, f) {
  return readJSON(groupsFile(p), {})[f] || [];
}
function saveGroups(p, f, list) {
  const all = readJSON(groupsFile(p), {});
  if (list.length) all[f] = list;
  else delete all[f];
  atomicWrite(groupsFile(p), JSON.stringify(all, null, 1));
}
// lines: "12-30,85" (lines of the current file) -> [[12, 30], [85, 85]]
function parseLines(spec) {
  return String(spec).split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(x);
    if (!m) throw httpErr(400, `Bad line range "${x}" (use e.g. 12-30,85)`);
    return [+m[1], +(m[2] || m[1])];
  });
}
// Put Claude's pending changes into one labelled group. With `lines`, the changes touching those lines of the
// current file (taken out of any group they were in); without, every change not yet in a group.
// Returns the number of changes grouped. Also drops groups whose changes were all accepted or rejected.
function groupChanges(p, f, opts) {
  const d = readDoc(p, f);
  const r = groupText(d.base, d.current, readGroups(p, f), opts);
  saveGroups(p, f, r.groups);
  return r.n;
}
// The same on given texts: returns { groups, n }.
function groupText(base, current, groups, { label, lines = null, request = null }) {
  const segments = MDDiff.buildSegments(base, current);
  const sigs = MDDiff.hunkSigs(segments);
  const owner = MDDiff.matchGroups(segments, groups);
  // keep only the signatures that still match a pending change
  groups = groups.map((g) => ({ ...g, hunks: sigs.filter((h) => owner.get(h.idx) === g.id).map(strip) })).filter((g) => g.hunks.length);
  const ranges = lines ? (typeof lines === 'string' ? parseLines(lines) : lines) : null;
  const pick = sigs.filter((h) => (ranges ? ranges.some(([a, b]) => h.line <= b && h.endLine >= a) : !owner.has(h.idx)));
  if (pick.length) {
    const taken = new Set(pick.map((h) => h.idx));
    groups = groups.map((g) => ({ ...g, hunks: sigs.filter((h) => owner.get(h.idx) === g.id && !taken.has(h.idx)).map(strip) })).filter((g) => g.hunks.length);
    groups.push({ id: newId(), label: String(label || 'Change').slice(0, 200), request, at: Date.now(), hunks: pick.map(strip) });
  }
  return { groups, n: pick.length };
}

// ---------- drafts: Claude edits a copy, and the user's files change only once, when it has finished ----------
// .collab/draft/<file>          the copies Claude edits
// .collab/draft/.start/<file>   the text each copy started from (the merge ancestor)
// .collab/draft/meta.json       { created, checkpoints: [{ file, label, lines, text }] } — one per `group` call
//                               (and per finished request): the copy's text at that moment, so that publishing can
//                               rebuild Claude's edits as the separate logical changes it declared.
const draftDir = (p) => path.join(collabDir(p), 'draft');
const draftFile = (p, f) => path.join(draftDir(p), checkFile(f));
const draftStart = (p, f) => path.join(draftDir(p), '.start', checkFile(f));
const draftMetaFile = (p) => path.join(draftDir(p), 'meta.json');
const hasDraft = (p) => fs.existsSync(draftMetaFile(p));
function draftChanged(p) {
  if (!hasDraft(p)) return [];
  return listFiles(p).filter((f) => {
    const t = readText(draftFile(p, f)), st = readText(draftStart(p, f));
    return t != null && st != null && t !== st;
  });
}
// Start a draft (copies of the documents as they are now). An unpublished draft with edits is kept; one without
// edits is refreshed so that it has the user's latest text.
function startDraft(p) {
  if (hasDraft(p) && draftChanged(p).length) return { dir: draftDir(p), kept: true };
  fs.rmSync(draftDir(p), { recursive: true, force: true });
  for (const f of listFiles(p)) {
    const t = readDoc(p, f).current;
    atomicWrite(draftFile(p, f), t);
    atomicWrite(draftStart(p, f), t);
  }
  atomicWrite(draftMetaFile(p), JSON.stringify({ created: Date.now(), checkpoints: [] }));
  return { dir: draftDir(p), kept: false };
}
// Text of a document for Claude: its draft copy while there is one.
function draftText(p, f) {
  return hasDraft(p) ? readText(draftFile(p, f)) ?? readDoc(p, f).current : readDoc(p, f).current;
}
// A remote chat uploads its copy (`text`, edited from `pulled`): merge it into the draft.
function draftPush(p, f, pulled, text) {
  if (!hasDraft(p)) startDraft(p);
  if (!listFiles(p).includes(f)) throw httpErr(404, `No file "${f}" in ${p} (only existing files can be changed)`);
  const cur = readText(draftFile(p, f)) ?? readDoc(p, f).current;
  if (readText(draftStart(p, f)) == null) atomicWrite(draftStart(p, f), readDoc(p, f).current);
  const r = MDDiff.merge3(pulled, text, cur);
  atomicWrite(draftFile(p, f), r.text);
  return r;
}
// `group` while drafting: remember the copy's text now, as the end of one logical change.
function draftCheckpoint(p, f, { label, lines = null, request = null }) {
  const meta = readJSON(draftMetaFile(p), { checkpoints: [] });
  const text = readText(draftFile(p, f));
  if (text == null) throw httpErr(404, `No draft copy of "${f}"`);
  const prev = [...meta.checkpoints].reverse().find((c) => c.file === f);
  const from = prev ? prev.text : readText(draftStart(p, f));
  if (!lines && text === from) return 0; // nothing new since the last group
  if (lines) parseLines(lines); // validate now
  meta.checkpoints.push({ file: f, label: String(label || 'Change').slice(0, 200), lines, request, text });
  atomicWrite(draftMetaFile(p), JSON.stringify(meta));
  const segs = MDDiff.buildSegments(from, text).filter((x) => x.eq == null);
  return lines ? 1 : segs.length;
}
// Line numbers of text `a` -> the same lines in text `b` (b = a plus other edits).
function mapLines(a, b, ranges) {
  const segs = MDDiff.buildSegments(a, b);
  const startsA = [0];
  for (let i = 0; i < a.length; i++) if (a[i] === '\n') startsA.push(i + 1);
  const mapPos = (p) => {
    let x = 0, y = 0;
    for (const s of segs) {
      const la = s.eq != null ? s.eq.length : s.del.length, lb = s.eq != null ? s.eq.length : s.ins.length;
      if (p < x + la || (p === x + la && s.eq != null)) return s.eq != null ? y + (p - x) : y;
      x += la; y += lb;
    }
    return y + (p - x);
  };
  const lineOf = (pos) => b.slice(0, pos).split('\n').length;
  return ranges.map(([s, e]) => [lineOf(mapPos(startsA[Math.max(0, s - 1)] ?? a.length)), lineOf(mapPos(startsA[Math.max(0, e - 1)] ?? a.length))]);
}
// Apply the draft to the user's files in one go: per file, replay the logical changes (checkpoints) onto the
// current text with a three-way merge (keeping whatever the user typed meanwhile), group them, and write the file
// once. `label` names what is left after the last checkpoint. Removes the draft. Returns [{ file, changes, conflicts }].
function publishDraft(p, { label, request = null } = {}) {
  if (!hasDraft(p)) return [];
  const meta = readJSON(draftMetaFile(p), { checkpoints: [] });
  const out = [];
  for (const f of draftChanged(p)) {
    const d = readDoc(p, f);
    let cur = d.current, prev = readText(draftStart(p, f)), groups = readGroups(p, f), conflicts = 0, n = 0;
    const steps = meta.checkpoints.filter((c) => c.file === f);
    steps.push({ label: label || 'Claude\u2019s edits', lines: null, request, text: readText(draftFile(p, f)) });
    for (const c of steps) {
      if (c.text === prev && !c.lines) continue;
      const m = MDDiff.merge3(prev, c.text, cur);
      conflicts += m.conflicts;
      const same = m.text === c.text;
      cur = m.text;
      const lines = c.lines ? (same ? parseLines(c.lines) : mapLines(c.text, cur, parseLines(c.lines))) : null;
      const r = groupText(d.base, cur, groups, { label: c.label, lines, request: c.request });
      groups = r.groups;
      n += r.n;
      prev = c.text;
    }
    if (cur !== d.current) writeDoc(p, f, d.base, cur);
    saveGroups(p, f, groups);
    out.push({ file: f, changes: n, conflicts });
  }
  fs.rmSync(draftDir(p), { recursive: true, force: true });
  return out;
}
function strip(h) { return { del: h.del, ins: h.ins, pre: h.pre, post: h.post }; }

// ---------- baseline: a fixed reference version that every change is compared against ----------
function readBaseline(p, f) {
  const text = readText(baselinePath(p, f));
  if (text == null) return null;
  const meta = readJSON(baselineMetaFile(p), {})[f] || {};
  return { text, label: meta.label || 'Baseline', source: meta.source || null, setAt: meta.setAt || null };
}
function setBaseline(p, f, text, { label, source } = {}) {
  atomicWrite(baselinePath(p, f), text);
  const meta = readJSON(baselineMetaFile(p), {});
  meta[f] = { label: label || 'Baseline', source: source || null, setAt: Date.now() };
  atomicWrite(baselineMetaFile(p), JSON.stringify(meta, null, 2));
}
function clearBaseline(p, f) {
  fs.rmSync(baselinePath(p, f), { force: true });
  const meta = readJSON(baselineMetaFile(p), {});
  if (meta[f]) { delete meta[f]; atomicWrite(baselineMetaFile(p), JSON.stringify(meta, null, 2)); }
}

function saveConflict(p, f, content) {
  const rel = path.join('.collab', 'conflicts', `${f.replace(/\.(md|tex)$/, '')}-${new Date().toISOString().replace(/[:.]/g, '-')}${f.endsWith('.tex') ? '.tex' : '.md'}`);
  atomicWrite(path.join(projDir(p), rel), content);
  return path.join('projects', p, rel);
}

// ---------- requests ----------
function checkId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9]{4,40}$/.test(id)) throw httpErr(400, 'Bad request id');
  return id;
}
function listRequests(p) {
  let names;
  try {
    names = fs.readdirSync(reqDir(p));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .map((n) => readJSON(path.join(reqDir(p), n), null))
    .filter(Boolean)
    .sort((a, b) => a.created - b.created);
}
const getRequest = (p, id) => readJSON(path.join(reqDir(p), checkId(id) + '.json'), null);
const saveRequest = (p, r) => atomicWrite(path.join(reqDir(p), checkId(r.id) + '.json'), JSON.stringify(r, null, 2));
const deleteRequest = (p, id) => fs.rmSync(path.join(reqDir(p), checkId(id) + '.json'), { force: true });

// ---------- watcher status ----------
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function watchStatus(p) {
  const w = readJSON(watcherFile(p), null);
  if (!w) return { state: 'off' };
  const now = Date.now();
  if (w.state === 'watching') {
    if (now - w.heartbeat < STALE_MS && pidAlive(w.pid)) return { state: 'watching', since: w.since };
    return { state: 'off', lastSeen: w.heartbeat };
  }
  if (w.state === 'working') {
    const active = listRequests(p).some((r) => r.status === 'in_progress');
    const age = now - w.since;
    if ((active && age < WORKING_MAX_MS) || age < WORKING_GRACE_MS) return { state: 'working', since: w.since };
    return { state: 'off', lastSeen: w.since };
  }
  return { state: 'off', lastSeen: w.heartbeat };
}

// ---------- LaTeX -> PDF ----------
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/Library/TeX/texbin'];
function findCompiler() {
  const dirs = [...(process.env.PATH || '').split(':'), ...EXTRA_PATH].filter(Boolean);
  for (const name of ['tectonic', 'latexmk', 'pdflatex'])
    for (const d of dirs) {
      const f = path.join(d, name);
      if (fs.existsSync(f)) return { name, bin: f };
    }
  return null;
}
function parseTexOutput(text) {
  const out = [], seen = new Set();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    // tectonic: "error: paper.tex:12: msg" or, for \input files, "error: intro:2: msg"
    let m = /^(error|warning): (?:([^\s:]+):(\d+): )?(.*)$/.exec(line), kind, file, ln, msg;
    if (m) [, kind, file, ln, msg] = m;
    else if ((m = /^(?:\.\/)?([^\s:]+\.tex):(\d+): (.*)$/.exec(line))) [, file, ln, msg] = ['', m[1], m[2], m[3]], (kind = 'error');
    else continue;
    if (/warnings were issued|use --print|--keep-logs/.test(msg)) continue;
    const key = `${kind}|${ln}|${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (file) file = file.replace(/^\.\//, '').replace(/^([^.]+)$/, '$1.tex');
    out.push({ kind, file: file || null, line: ln ? +ln : null, message: msg });
  }
  const generic = /something bad happened inside|unrecoverable error|halted on potentially-recoverable|its output follows/i;
  const specific = out.some((e) => e.kind === 'error' && !generic.test(e.message));
  return out
    .filter((e) => !(specific && generic.test(e.message)))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'error' ? -1 : 1))
    .slice(0, 60);
}
const compiling = new Map();
// Which file to actually compile when `f` is opened. A file with its own \documentclass compiles itself;
// otherwise: a "% !TEX root = x.tex" comment, then the file that \input / \include s it, then main.tex.
const texCode = (s) => (s || '').replace(/(^|[^\\])%.*$/gm, '$1');
const texBase = (name) => name.trim().replace(/^\.\//, '').replace(/\.tex$/, '');
function resolveTexRoot(p, f) {
  const read = (name) => readText(filePath(p, name)) || '';
  const isRoot = (name) => /\\documentclass\b/.test(texCode(read(name)));
  if (isRoot(f)) return { root: f, reason: 'self' };
  const magic = /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/im.exec(read(f).split('\n').slice(0, 5).join('\n'));
  if (magic) {
    const name = texBase(magic[1]).replace(/^.*\//, '') + '.tex';
    if (listFiles(p).includes(name)) return { root: name, reason: 'magic' };
  }
  const texFiles = listFiles(p).filter((x) => x.endsWith('.tex'));
  const includers = (name) => {
    const want = texBase(name);
    return texFiles.filter((x) => x !== name && [...texCode(read(x)).matchAll(/\\(?:input|include|subfile)\s*\{([^}]*)\}/g)].some((m) => texBase(m[1]) === want));
  };
  // Walk up the chain of includes (intro.tex <- chapter1.tex <- main.tex) collecting every document
  // (a file with \documentclass) that pulls this file in. main.tex wins if it is one of them, else the nearest.
  const seen = new Set([f]);
  const roots = [];
  let level = [f];
  for (let depth = 0; depth < 6 && level.length; depth++) {
    const next = [];
    for (const name of level)
      for (const inc of includers(name)) {
        if (seen.has(inc)) continue;
        seen.add(inc);
        if (isRoot(inc)) roots.push(inc);
        else next.push(inc);
      }
    level = next;
  }
  if (roots.includes('main.tex')) return { root: 'main.tex', reason: 'included' };
  if (roots.length) return { root: roots[0], reason: 'included' };
  if (f !== 'main.tex' && texFiles.includes('main.tex')) return { root: 'main.tex', reason: 'main' };
  return { root: f, reason: 'self' };
}

function findLatexdiff() {
  const dirs = [...(process.env.PATH || '').split(':'), ...EXTRA_PATH].filter(Boolean);
  for (const d of dirs) if (fs.existsSync(path.join(d, 'latexdiff'))) return path.join(d, 'latexdiff');
  return null;
}
const run = (bin, args, opts) =>
  new Promise((resolve) => execFile(bin, args, opts, (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' })));
const MARKUP_RE = /\{\+\+([\s\S]*?)\+\+\}|\{--([\s\S]*?)--\}|\{>>([\s\S]*?)<<\}/g;
const cleanMarkup = (t) => t.replace(MARKUP_RE, (_, ins) => ins ?? '');
// cleanMarkup, plus which line of the original each line of the result comes from: map[i] = original line of line i+1
// (a line that joins several original lines maps to the one that holds most of its text)
function cleanWithMap(t) {
  let out = '', orig = 1, last = 0, m, count = new Map();
  const map = [];
  const close = () => {
    let best = orig, n = -1;
    for (const [ln, k] of count) if (k > n) { best = ln; n = k; }
    map.push(best);
    count = new Map();
  };
  const keep = (s) => {
    for (const ch of s) {
      out += ch;
      if (ch === '\n') { if (!count.size) count.set(orig, 0); close(); orig++; }
      else if (ch.trim()) count.set(orig, (count.get(orig) || 0) + 1);
    }
  };
  const skip = (s) => { for (const ch of s) if (ch === '\n') orig++; };
  MARKUP_RE.lastIndex = 0;
  while ((m = MARKUP_RE.exec(t))) {
    keep(t.slice(last, m.index));
    if (m[1] != null) { skip('{++'); keep(m[1]); skip('++}'); } else skip(m[0]);
    last = m.index + m[0].length;
  }
  keep(t.slice(last));
  if (!count.size) count.set(orig, 0);
  close();
  return { text: out, map };
}

// Inline \input / \include of project files (as latexdiff --flatten would), remembering where every line of the
// result comes from: map[i] = [file, line in the cleaned text of that file].
function flattenTex(root, get, names) {
  const lines = [], map = [];
  const walk = (name, depth, seen) => {
    const text = get(name);
    text.split('\n').forEach((line, i) => {
      const code = line.replace(/(^|[^\\])%.*$/, '$1');
      const m = depth < 10 && /\\(input|include)\s*\{([^}]*)\}/.exec(code);
      const target = m && names.find((n) => texBase(n) === texBase(m[2]).replace(/^.*\//, ''));
      if (!m || !target || seen.has(target)) { lines.push(line); map.push([name, i + 1]); return; }
      const before = line.slice(0, m.index), after = line.slice(m.index + m[0].length);
      if (before.trim()) { lines.push(before); map.push([name, i + 1]); }
      if (m[1] === 'include') { lines.push('\\clearpage'); map.push([name, i + 1]); }
      walk(target, depth + 1, new Set([...seen, target]));
      if (m[1] === 'include') { lines.push('\\clearpage'); map.push([name, i + 1]); }
      if (after.trim()) { lines.push(after); map.push([name, i + 1]); }
    });
  };
  walk(root, 0, new Set([root]));
  return { text: lines.join('\n'), map };
}

// Which line of the flattened new text each line of latexdiff's output comes from (latexdiff keeps unchanged
// lines as they are; changed lines are matched by their words, ignoring the \DIF… markup).
function stripDif(line) {
  let out = '', i = 0;
  while (i < line.length) {
    const m = /^\\DIF(add|del)(FL)?(begin|end)?(FL)?\b/.exec(line.slice(i));
    if (!m) {
      if (line.startsWith('%DIF', i)) break;
      out += line[i++];
      continue;
    }
    i += m[0].length;
    if (m[3]) continue; // \DIFaddbegin etc.
    while (line[i] === ' ') i++;
    if (line[i] !== '{') continue;
    let depth = 0, j = i;
    for (; j < line.length; j++) { if (line[j] === '{' && line[j - 1] !== '\\') depth++; else if (line[j] === '}' && line[j - 1] !== '\\' && --depth === 0) break; }
    if (m[1] === 'add') out += line.slice(i + 1, j);
    i = j + 1;
  }
  return out;
}
function alignDiff(diffText, newText) {
  const D = diffText.split('\n'), N = newText.split('\n');
  const MD = globalThis.MDDiff || (require('./public/diff.js'), globalThis.MDDiff);
  // compare without the \DIF… markup and without spacing, so unchanged text matches exactly
  const key = (s) => s.replace(/\s+/g, '');
  const ops = MD.myers(D.map((l) => key(stripDif(l))), N.map(key), 20000);
  const map = new Array(D.length).fill(0); // D line -> N line (1-based), 0 = unknown yet
  let d = 0, n = 0;
  const pending = []; // [dIndex] in the current gap
  let gapN = [];
  const words = (s) => new Set((s.match(/[\p{L}\p{N}]{3,}/gu) || []).map((w) => w.toLowerCase()));
  const flush = () => {
    for (const di of pending) {
      const w = words(stripDif(D[di]));
      // a line with markup but no words (e.g. the closing "}" of \DIFadd{…}): TeX reports the text of the
      // command at this line, so it belongs with the line before
      if (!w.size && D[di].trim() && di > 0) { map[di] = map[di - 1]; continue; }
      let best = 0, bestN = 0;
      for (const ni of gapN) {
        const nw = words(N[ni]);
        let k = 0;
        for (const x of w) if (nw.has(x)) k++;
        if (k > best) { best = k; bestN = ni + 1; }
      }
      // nothing in common (e.g. a deleted passage): the line where the gap is
      map[di] = bestN || (gapN.length ? gapN[0] + 1 : Math.min(n + 1, N.length));
    }
    pending.length = 0;
    gapN = [];
  };
  for (const o of ops) {
    if (o.t === 'eq') { flush(); map[d] = n + 1; d++; n++; }
    else if (o.t === 'del') { pending.push(d); d++; }
    else { gapN.push(n); n++; }
  }
  flush();
  return map;
}

// opts.variant:
//   'clean'    (default) the current text
//   'baseline' the baseline versions (files without a baseline use their current text) -> build/baseline/
//   'diff'     the current text with every change since the baseline marked (latexdiff) -> build/diff/
// (opts.baseline: true is the same as variant 'baseline'.) The variants never overwrite each other's PDF.
// A line of a compiled source (file name, line) -> { file, line } in the user's files (null if unknown).
function toSource(sync, file, line) {
  if (sync.diffMap && file === sync.root) {
    const hit = sync.diffMap[line - 1];
    return hit ? { file: hit[0], line: hit[1] } : null;
  }
  const m = sync.lineMaps[file];
  return { file, line: m ? m[line - 1] || line : line };
}
// The reverse: a line of the user's file -> the line of the compiled source that holds it.
function fromSource(sync, file, line) {
  if (sync.diffMap) {
    let best = null;
    sync.diffMap.forEach(([fl, ln], i) => {
      if (fl !== file || ln > line) return;
      if (!best || ln > best.ln) best = { ln, i };
    });
    return best ? { file: sync.root, line: best.i + 1 } : null;
  }
  const m = sync.lineMaps[file];
  if (!m) return { file, line };
  const i = m.findIndex((o) => o >= line);
  return { file, line: i < 0 ? m.length : i + 1 };
}

// Everything a PDF depends on: the project's files (name, size, modification time; build output and app state
// left out) and, for the baseline / changes PDFs, the baselines. Same fingerprint -> the PDF is up to date.
function compileFingerprint(p, variant, compiler) {
  const h = crypto.createHash('sha1');
  h.update(`${variant}|${compiler}\n`);
  const walk = (dir, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || (depth === 0 && e.name === 'build')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 6) walk(full, `${rel}${e.name}/`, depth + 1); continue; }
      const st = fs.statSync(full);
      h.update(`${rel}${e.name}|${st.size}|${st.mtimeMs}\n`);
    }
  };
  walk(projDir(p), '', 0);
  if (variant !== 'clean')
    for (const x of listFiles(p)) {
      const b = readText(baselinePath(p, x));
      if (b != null) h.update(`baseline:${x}|${hash(b)}\n`);
    }
  return h.digest('hex');
}

// opts.force: compile even when nothing changed since the last successful compile of this variant.
function compileTex(p, f, { variant, baseline = false, force = false } = {}) {
  variant = variant || (baseline ? 'baseline' : 'clean');
  if (!['clean', 'baseline', 'diff', 'draft'].includes(variant)) throw httpErr(400, 'Unknown PDF variant');
  checkFile(f);
  if (!f.endsWith('.tex')) return Promise.resolve({ ok: false, errors: [{ kind: 'error', message: 'Only .tex files can be compiled' }] });
  const requested = f;
  const { root, reason } = resolveTexRoot(p, f);
  f = root;
  const key = `${p}/${f}#${variant}`;
  if (compiling.has(key)) return compiling.get(key);
  const sub = variant === 'clean' ? [] : [variant];
  const fail = (message, extra = {}) => ({ ok: false, compiler: null, root: f, requested, rootReason: reason, variant, errors: [{ kind: 'error', line: null, message }], ...extra });
  const job = (async () => {
    const c = findCompiler();
    if (!c) return fail('No LaTeX compiler found. Install one, e.g.: brew install tectonic');
    const dir = projDir(p);
    const out = path.join(dir, 'build', ...sub);
    fs.mkdirSync(out, { recursive: true });
    // Nothing changed since the last good compile of this variant: hand back that PDF.
    const lastFile = path.join(out, f.replace(/\.tex$/, '.last.json'));
    const fp = compileFingerprint(p, variant, c.name);
    const last = readJSON(lastFile, null);
    if (!force && variant !== 'draft' && last && last.fp === fp && last.result.ok && fs.existsSync(path.join(dir, 'build', last.result.pdf)))
      return { ...last.result, requested, cached: true, ms: 0 };
    const texs = listFiles(p).filter((x) => x.endsWith('.tex'));
    // the draft variant compiles Claude's draft copies (see publishDraft) into build/draft/
    const current = (x) => (variant === 'draft' ? readText(draftFile(p, x)) : null) ?? readText(filePath(p, x)) ?? '';
    const old = (x) => readText(baselinePath(p, x)) ?? current(x);
    // Suggestions {++ ++}/{-- --} and instructions {>> <<} are not LaTeX: compile a cleaned copy
    // (suggestions applied, instructions removed) when any .tex file contains them, or for the other variants.
    let cwd = dir;
    // For clicking in the PDF: which line of the user's files each line of the compiled sources is.
    //   lineMaps[file] = original line per line of the compiled copy (absent: same lines)
    //   diffMap = [file, original line] per line of the generated diff source
    const sync = { variant, root: f, lineMaps: {}, diffMap: null };
    if (variant !== 'clean' || texs.some((x) => /\{\+\+|\{--|\{>>/.test(current(x)))) {
      cwd = path.join(out, '.src');
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.mkdirSync(cwd, { recursive: true });
      for (const x of texs) {
        const cw = cleanWithMap(variant === 'baseline' ? old(x) : current(x));
        fs.writeFileSync(path.join(cwd, x), cw.text);
        sync.lineMaps[x] = cw.map;
      }
    }
    if (variant === 'diff') {
      if (!texs.some((x) => fs.existsSync(baselinePath(p, x))))
        return fail('This project has no baseline yet. Set one with ⇆ (next to + under Files) to get a PDF with the changes.');
      const ld = findLatexdiff();
      if (!ld) return fail('The PDF with changes needs latexdiff. It comes with MacTeX / TeX Live; with Homebrew: brew install latexdiff');
      // Both versions with their \input / \include files inlined (by us, to know where every line comes from)
      const cleanedNew = {};
      for (const x of texs) cleanedNew[x] = cleanWithMap(current(x));
      const oldFlat = flattenTex(f, (x) => cleanMarkup(old(x)), texs);
      const newFlat = flattenTex(f, (x) => cleanedNew[x].text, texs);
      const oldFile = path.join(out, '.old.tex'), newFile = path.join(out, '.new.tex');
      fs.writeFileSync(oldFile, oldFlat.text);
      fs.writeFileSync(newFile, newFlat.text);
      const r = await run(ld, ['--encoding=utf8', oldFile, newFile], { cwd: out, timeout: 120000, maxBuffer: 50e6 });
      if (r.err || !r.stdout.trim()) return fail('latexdiff could not compare the two versions (see output)', { output: (r.stderr || String(r.err)).slice(-8000) });
      fs.writeFileSync(path.join(cwd, f), r.stdout);
      // diff line -> flattened new line -> (file, cleaned line) -> (file, original line)
      sync.diffMap = alignDiff(r.stdout, newFlat.text).map((nl) => {
        const [file, cl] = newFlat.map[Math.max(0, nl - 1)] || [f, 1];
        return [file, cleanedNew[file].map[cl - 1] || cl];
      });
    }
    const args =
      c.name === 'tectonic' ? ['-X', 'compile', '--outdir', out, '--keep-logs', '--synctex', ...(cwd !== dir ? ['-Z', `search-path=${dir}`] : []), f]
      : c.name === 'latexmk' ? ['-pdf', '-synctex=1', '-interaction=nonstopmode', '-halt-on-error', '-file-line-error', `-outdir=${out}`, f]
      : ['-synctex=1', '-interaction=nonstopmode', '-halt-on-error', '-file-line-error', `-output-directory=${out}`, f];
    const pdfName = f.replace(/\.tex$/, '.pdf');
    const pdfPath = path.join(out, pdfName);
    const before = fs.existsSync(pdfPath) ? fs.statSync(pdfPath).mtimeMs : 0;
    const started = Date.now();
    const env = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH].join(':') };
    // the prepared copy (cwd) first, then the project folder for figures and styles
    if (cwd !== dir) env.TEXINPUTS = `.:${dir}:${process.env.TEXINPUTS || ''}`;
    const r = await run(c.bin, args, { cwd, timeout: 180000, maxBuffer: 20e6, env });
    const output = `${r.stdout}\n${r.stderr}`;
    // error line numbers refer to the compiled copy: translate them to the user's files
    const errors = parseTexOutput(output).map((e) => {
      if (!e.line) return e;
      const file = e.file || f;
      const at = toSource(sync, file, e.line);
      return at ? { ...e, file: at.file, line: at.line } : { ...e, file: null, line: null };
    });
    fs.writeFileSync(path.join(out, pdfName.replace(/\.pdf$/, '.syncmap.json')), JSON.stringify(sync));
    const exists = fs.existsSync(pdfPath);
    const fresh = exists && fs.statSync(pdfPath).mtimeMs > before;
    const ok = !r.err && fresh;
    if (!ok && !errors.some((e) => e.kind === 'error'))
      errors.unshift({ kind: 'error', line: null, message: r.err && r.err.killed ? 'Compilation timed out' : 'Compilation failed (see output)' });
    const result = {
      ok, compiler: c.name, ms: Date.now() - started, pdf: exists ? [...sub, pdfName].join('/') : null, stale: exists && !fresh,
      root: f, requested, rootReason: reason, variant, baseline: variant === 'baseline',
      pdfPath: exists ? path.join('projects', p, 'build', ...sub, pdfName) : null, errors, output: output.slice(-8000),
    };
    // fingerprint taken before compiling: an edit made meanwhile still triggers the next compile
    if (ok) fs.writeFileSync(lastFile, JSON.stringify({ fp, result }));
    else fs.rmSync(lastFile, { force: true });
    return result;
  })().finally(() => compiling.delete(key));
  compiling.set(key, job);
  return job;
}

module.exports = {
  findCompiler, compileTex, resolveTexRoot, toSource, fromSource,
  ROOT, PROJECTS, PORT, HEARTBEAT_MS, STALE_MS,
  httpErr, checkName, checkFile, projDir, collabDir, watcherFile, exists, requireProject,
  atomicWrite, readText, readJSON, hash, newId,
  listProjects, listFiles, createProject, createFile, renameFile, readDoc, writeDoc, saveConflict,
  baselinePath, readBaseline, setBaseline, clearBaseline,
  listRequests, getRequest, saveRequest, deleteRequest,
  readGroups, groupChanges, deleteFile, restoreFile,
  draftDir, hasDraft, draftChanged, startDraft, draftText, draftPush, draftCheckpoint, publishDraft, draftFile,
  pidAlive, watchStatus,
};
