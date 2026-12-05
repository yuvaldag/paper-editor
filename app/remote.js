'use strict';
// Remote access: lets a Claude Code session on another machine (e.g. a cloud session) watch a project.
//
// The web server stays on this computer. `cloudflared` gives it a temporary public https address (a "quick
// tunnel"), and every request that comes through the tunnel must carry a secret token. Through the tunnel only
// the /api/remote/* routes below can be reached; the rest of the app stays local.
//
// The remote chat uses the normal CLI after `cli.js connect <url> <token>` (see cli.js, remote mode):
//   POST /api/remote/watch {project}            long poll (≤45 s): runs `cli.js watch` here and returns its output
//   GET  /api/remote/files?project=…            the project's documents (current text)
//   POST /api/remote/push {project,file,pulled,text}  upload an edited copy; merged into the current text, so it
//                                               shows up as Claude's tracked changes
//   POST /api/remote/run {args}                 run one of the CLI commands below here and return its output
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const L = require('./lib');
const Git = require('./git');
require('./public/diff.js');
const MDDiff = globalThis.MDDiff;

const CLI_PATH = path.join(__dirname, 'cli.js');
const RUN_ALLOWED = new Set(['done', 'group', 'message', 'compile', 'results', 'requests', 'list']);
const POLL_MS = 45000; // below Cloudflare's 100 s limit for a request
const ABANDON_MS = 3 * 60000; // no poll for this long: the remote chat is gone, stop its watcher

// ---------- the tunnel ----------
let tunnel = null; // { proc, url, token, startedAt, error }

function findCloudflared() {
  for (const p of ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']) if (fs.existsSync(p)) return p;
  for (const d of (process.env.PATH || '').split(':')) {
    const p = path.join(d, 'cloudflared');
    if (d && fs.existsSync(p)) return p;
  }
  return null;
}
// the last error line cloudflared printed, for the message shown in the app
function lastErr(log) {
  const l = String(log || '').split('\n').filter((x) => /ERR|error|failed/i.test(x)).pop();
  return l ? `: ${l.replace(/^\S+\s+(ERR|INF|WRN)\s+/, '').slice(0, 300)}` : '';
}
function status() {
  return {
    installed: !!findCloudflared(),
    running: !!(tunnel && tunnel.url),
    starting: !!(tunnel && !tunnel.url && !tunnel.error),
    url: tunnel && tunnel.url,
    token: tunnel && tunnel.url ? tunnel.token : null,
    error: tunnel && tunnel.error,
    startedAt: tunnel && tunnel.startedAt,
  };
}
function start() {
  if (tunnel && (tunnel.url || !tunnel.error)) return waitReady();
  const bin = findCloudflared();
  if (!bin) throw L.httpErr(400, 'cloudflared is not installed. Install it with: brew install cloudflared');
  const t = { url: null, token: crypto.randomBytes(24).toString('base64url'), startedAt: Date.now(), error: null };
  t.proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${L.PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.log = '';
  const onData = (d) => {
    t.log = (t.log + d).slice(-3000);
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(d));
    if (m && !t.url) t.url = m[0];
  };
  t.proc.stdout.on('data', onData);
  t.proc.stderr.on('data', onData);
  t.proc.on('exit', (code) => {
    if (tunnel === t) tunnel = code === 0 || t.stopped ? null : { ...t, url: null, error: `cloudflared stopped (exit code ${code})${lastErr(t.log)}` };
  });
  t.proc.on('error', (e) => { t.error = e.message; });
  tunnel = t;
  return waitReady();
}
async function waitReady() {
  for (let i = 0; i < 300 && tunnel && !tunnel.url && !tunnel.error; i++) await new Promise((r) => setTimeout(r, 100));
  if (tunnel && !tunnel.url && !tunnel.error) tunnel.error = 'cloudflared did not report an address within 30 s';
  return status();
}
function stop() {
  if (tunnel && tunnel.proc) { tunnel.stopped = true; try { tunnel.proc.kill(); } catch {} }
  tunnel = null;
  for (const [p, w] of watchers) { try { w.proc.kill('SIGTERM'); } catch {} watchers.delete(p); }
  return status();
}
process.on('exit', () => { if (tunnel && tunnel.proc) try { tunnel.proc.kill(); } catch {} });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => process.exit(0));

// Is this request coming through the tunnel (or otherwise not from this computer's browser)?
function isRemote(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
  return !local || !!(req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
}
function tokenOk(req) {
  if (!tunnel || !tunnel.url) return false;
  const m = /^Bearer\s+(.+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const a = Buffer.from(m[1].trim()), b = Buffer.from(tunnel.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- remote watchers: `cli.js watch` running here on behalf of the remote chat ----------
const watchers = new Map(); // project -> { proc, out, exited, lastPoll, waiters }
setInterval(() => {
  for (const [p, w] of watchers)
    if (!w.exited && Date.now() - w.lastPoll > ABANDON_MS) { try { w.proc.kill('SIGTERM'); } catch {} watchers.delete(p); }
}, 30000).unref();

function startWatcher(p) {
  const w = { out: '', exited: false, lastPoll: Date.now(), waiters: [] };
  w.proc = spawn(process.execPath, [CLI_PATH, 'watch', p], { env: { ...process.env, MD_STUDIO_PORT: String(L.PORT), PAPER_EDITOR_LOCAL: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  w.proc.stdout.on('data', (d) => (w.out += d));
  w.proc.stderr.on('data', (d) => (w.out += d));
  w.proc.on('exit', () => { w.exited = true; w.waiters.splice(0).forEach((f) => f()); });
  watchers.set(p, w);
  return w;
}
async function watch(p) {
  L.requireProject(p);
  let w = watchers.get(p);
  if (!w) w = startWatcher(p);
  w.lastPoll = Date.now();
  if (!w.exited) await new Promise((r) => { const t = setTimeout(r, POLL_MS); w.waiters.push(() => { clearTimeout(t); r(); }); });
  w.lastPoll = Date.now();
  if (!w.exited) return { done: false };
  watchers.delete(p);
  return { done: true, output: w.out, projDir: L.projDir(p), cli: CLI_PATH };
}

// ---------- files ----------
function files(p) {
  L.requireProject(p);
  return { projDir: L.projDir(p), files: L.listFiles(p).map((f) => ({ name: f, text: L.readDoc(p, f).current })) };
}
// The remote chat edited its copy (`text`) of what it last downloaded (`pulled`). Apply its edits to the file as
// it is now (the user may have typed meanwhile): a three-way merge. The accepted text is not touched, so the
// edits show up as Claude's tracked changes.
function push(p, f, pulled, text) {
  L.requireProject(p);
  L.checkFile(f);
  if (!L.listFiles(p).includes(f)) throw L.httpErr(404, `No file "${f}" in ${p} (the remote copy can only change existing files)`);
  const d = L.readDoc(p, f);
  const { text: merged, conflicts } = MDDiff.merge3(pulled, text, d.current);
  if (merged !== d.current) {
    L.writeDoc(p, f, d.base, merged);
    Git.noteEdit(p);
  }
  return { text: merged, conflicts };
}
function run(args) {
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === 'string')) throw L.httpErr(400, 'args: a list of strings');
  if (!RUN_ALLOWED.has(args[0])) throw L.httpErr(400, `Command "${args[0]}" is not available remotely (allowed: ${[...RUN_ALLOWED].join(', ')})`);
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], { env: { ...process.env, MD_STUDIO_PORT: String(L.PORT), PAPER_EDITOR_LOCAL: '1' }, timeout: 300000, maxBuffer: 20e6 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), cli: CLI_PATH })
    );
  });
}

module.exports = { status, start, stop, isRemote, tokenOk, watch, files, push, run };
