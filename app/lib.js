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
const cleanMarkup = (t) => t.replace(/\{\+\+([\s\S]*?)\+\+\}|\{--([\s\S]*?)--\}|\{>>([\s\S]*?)<<\}/g, (_, ins) => ins ?? '');

// opts.variant:
//   'clean'    (default) the current text
//   'baseline' the baseline versions (files without a baseline use their current text) -> build/baseline/
//   'diff'     the current text with every change since the baseline marked (latexdiff) -> build/diff/
// (opts.baseline: true is the same as variant 'baseline'.) The variants never overwrite each other's PDF.
function compileTex(p, f, { variant, baseline = false } = {}) {
  variant = variant || (baseline ? 'baseline' : 'clean');
  if (!['clean', 'baseline', 'diff'].includes(variant)) throw httpErr(400, 'Unknown PDF variant');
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
    const texs = listFiles(p).filter((x) => x.endsWith('.tex'));
    const current = (x) => readText(filePath(p, x)) ?? '';
    const old = (x) => readText(baselinePath(p, x)) ?? current(x);
    // Suggestions {++ ++}/{-- --} and instructions {>> <<} are not LaTeX: compile a cleaned copy
    // (suggestions applied, instructions removed) when any .tex file contains them, or for the other variants.
    let cwd = dir;
    if (variant !== 'clean' || texs.some((x) => /\{\+\+|\{--|\{>>/.test(current(x)))) {
      cwd = path.join(out, '.src');
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.mkdirSync(cwd, { recursive: true });
      for (const x of texs) fs.writeFileSync(path.join(cwd, x), cleanMarkup(variant === 'baseline' ? old(x) : current(x)));
    }
    if (variant === 'diff') {
      if (!texs.some((x) => fs.existsSync(baselinePath(p, x))))
        return fail('This project has no baseline yet. Set one with ⇆ (next to + under Files) to get a PDF with the changes.');
      const ld = findLatexdiff();
      if (!ld) return fail('The PDF with changes needs latexdiff. It comes with MacTeX / TeX Live; with Homebrew: brew install latexdiff');
      // old and new trees side by side; latexdiff --flatten follows \input / \include within each tree
      const oldDir = path.join(out, '.old'), newDir = path.join(out, '.new');
      for (const [d, get] of [[oldDir, old], [newDir, current]]) {
        fs.rmSync(d, { recursive: true, force: true });
        fs.mkdirSync(d, { recursive: true });
        for (const x of texs) fs.writeFileSync(path.join(d, x), cleanMarkup(get(x)));
      }
      const r = await run(ld, ['--flatten', '--encoding=utf8', path.join(oldDir, f), path.join(newDir, f)], { cwd: newDir, timeout: 120000, maxBuffer: 50e6 });
      if (r.err || !r.stdout.trim()) return fail('latexdiff could not compare the two versions (see output)', { output: (r.stderr || String(r.err)).slice(-8000) });
      fs.writeFileSync(path.join(cwd, f), r.stdout);
    }
    const args =
      c.name === 'tectonic' ? ['-X', 'compile', '--outdir', out, '--keep-logs', ...(cwd !== dir ? ['-Z', `search-path=${dir}`] : []), f]
      : c.name === 'latexmk' ? ['-pdf', '-interaction=nonstopmode', '-halt-on-error', '-file-line-error', `-outdir=${out}`, f]
      : ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error', `-output-directory=${out}`, f];
    const pdfName = f.replace(/\.tex$/, '.pdf');
    const pdfPath = path.join(out, pdfName);
    const before = fs.existsSync(pdfPath) ? fs.statSync(pdfPath).mtimeMs : 0;
    const started = Date.now();
    const env = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH].join(':') };
    // the prepared copy (cwd) first, then the project folder for figures and styles
    if (cwd !== dir) env.TEXINPUTS = `.:${dir}:${process.env.TEXINPUTS || ''}`;
    const r = await run(c.bin, args, { cwd, timeout: 180000, maxBuffer: 20e6, env });
    const output = `${r.stdout}\n${r.stderr}`;
    let errors = parseTexOutput(output);
    // line numbers of the generated diff source don't match the user's files
    if (variant === 'diff') errors = errors.map((e) => ({ ...e, file: null, line: null }));
    const exists = fs.existsSync(pdfPath);
    const fresh = exists && fs.statSync(pdfPath).mtimeMs > before;
    const ok = !r.err && fresh;
    if (!ok && !errors.some((e) => e.kind === 'error'))
      errors.unshift({ kind: 'error', line: null, message: r.err && r.err.killed ? 'Compilation timed out' : 'Compilation failed (see output)' });
    return {
      ok, compiler: c.name, ms: Date.now() - started, pdf: exists ? [...sub, pdfName].join('/') : null, stale: exists && !fresh,
      root: f, requested, rootReason: reason, variant, baseline: variant === 'baseline',
      pdfPath: exists ? path.join('projects', p, 'build', ...sub, pdfName) : null, errors, output: output.slice(-8000),
    };
  })().finally(() => compiling.delete(key));
  compiling.set(key, job);
  return job;
}

module.exports = {
  findCompiler, compileTex, resolveTexRoot,
  ROOT, PROJECTS, PORT, HEARTBEAT_MS, STALE_MS,
  httpErr, checkName, checkFile, projDir, collabDir, watcherFile, exists, requireProject,
  atomicWrite, readText, readJSON, hash, newId,
  listProjects, listFiles, createProject, createFile, renameFile, readDoc, writeDoc, saveConflict,
  baselinePath, readBaseline, setBaseline, clearBaseline,
  listRequests, getRequest, saveRequest, deleteRequest,
  pidAlive, watchStatus,
};
