#!/usr/bin/env node
'use strict';
// Command-line side of the protocol, used by Claude chats. See CLAUDE.md.
//
//   node app/cli.js create <project>          create a project (and start the web server if needed)
//   node app/cli.js watch <project>           block silently until the app sends requests, then print them and exit
//   node app/cli.js done <project> <id> [--answer] [note]  mark a request handled (note is shown to the user;
//                                             --answer: it was a question, and the note is the answer)
//   node app/cli.js group <project> <file> "label" [--lines 12-30,85]
//                                             make Claude's pending changes on those lines (default: all not yet
//                                             grouped) one logical change that the user accepts / rejects as a unit
//   node app/cli.js message <project> "<text>" [--file f.md] [--quote "exact text"]
//                                             send the user a message (optionally pinned to a passage)
//   node app/cli.js create <project> --git <url>  create a project by cloning a git repository
//   node app/cli.js git <project> status|sync|init|connect <url>|auto on|off
//   node app/cli.js conflict <project> <file>  show base / local / remote versions of a conflicted file
//   node app/cli.js baseline <project> <file> [--current | --git <rev> | --from <path> | --clear] [--label "name"] [--all]
//                                             show or set the baseline version that changes are displayed against
//   node app/cli.js compile <project> <file.tex> [--baseline | --diff]  compile LaTeX to projects/<project>/build/<file>.pdf
//                                             (--baseline: the baseline versions -> build/baseline/; --diff: the current
//                                             text with the changes since the baseline marked, via latexdiff -> build/diff/)
//   node app/cli.js results <project> <id> '<json>' | --file f.json
//                                             answer a smart-search request: [{"quote": "...", "why": "..."}, ...]
//   node app/cli.js requests <project>        list open requests
//   node app/cli.js list                      list projects and their watch status
//   node app/cli.js connect <url> <token>     remote mode: work on the projects of a paper editor on another computer
//                                             through its tunnel (☁ Remote in the app); disconnect: back to local
//   node app/cli.js pull|push <project>       remote mode: download the project's files / upload your edits
//   node app/cli.js serve                     start the web server in the background if it isn't running

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const L = require('./lib');
const Git = require('./git');

const CLI = `node "${path.join(__dirname, 'cli.js')}"`;
const URL_BASE = `http://localhost:${L.PORT}`;
const q = (s) => JSON.stringify(s);

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${URL_BASE}/api/ping`, { timeout: 800 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d.includes('paper-editor')));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}
async function ensureServer() {
  if (await ping()) return `Web app: ${URL_BASE} (already running)`;
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await ping()) return `Web app: ${URL_BASE} (started)`;
  }
  return `Could not confirm the web server started; run: node "${path.join(__dirname, 'server.js')}"`;
}

function fmtRequest(r, i, p) {
  const lines = [];
  lines.push(`[${i + 1}] id=${r.id}  type=${r.type}  file=${r.file || '(project-wide)'}`);
  if (r.type === 'merge') {
    lines.push(`    ${r.text}`);
    lines.push(`    Conflicted files: ${(r.files || []).join(', ')}`);
    return lines.join('\n');
  }
  if (r.type === 'instructions') {
    lines.push(`    Instructions written by the user into ${r.file} as {>>…<<} notes, each at the place it applies:`);
    (r.items || []).forEach((x, k) => {
      lines.push(`    (${k + 1})${x.line ? ` line ${x.line}` : ''}: ${q(x.text)}`);
      if (x.before || x.after) lines.push(`        context: ${q(`…${x.before || ''}⟦HERE⟧${x.after || ''}…`)}`);
    });
    return lines.join('\n');
  }
  if (r.type === 'search') {
    lines.push(`    SMART SEARCH in ${r.file}: ${q(r.prompt || r.text)}`);
    lines.push(`    Find the places that match (do NOT edit any file) and report them with:`);
    lines.push(`    ${CLI} results ${q(p || '<project>')} ${r.id} '[{"quote": "exact short phrase from the file", "why": "one sentence"}, …]'`);
    return lines.join('\n');
  }
  if (r.type === 'comment') {
    lines.push(`    Selected text${r.line ? ` (line ${r.line})` : ''}: ${q(r.quote)}`);
    if (r.prefix || r.suffix) lines.push(`    In context: ${q(`…${r.prefix || ''}⟦${r.quote}⟧${r.suffix || ''}…`)}`);
    lines.push(`    Comment: ${q(r.text)}`);
  } else {
    if (r.replyToText) lines.push(`    (Reply to your earlier message: ${q(r.replyToText)})`);
    lines.push(`    ${r.replyToText ? 'Reply' : 'Request'}: ${q(r.text)}`);
  }
  return lines.join('\n');
}

function printWork(p, reqs) {
  const dir = L.projDir(p);
  const draft = L.startDraft(p);
  console.log(`Project ${q(p)} has ${reqs.length} new request(s) from the Paper Editor app.`);
  console.log(`Project folder: ${dir}`);
  console.log(`DRAFT FOLDER (edit the files here, not in the project folder): ${draft.dir}
  ${L.listFiles(p).map((f) => path.join(draft.dir, f)).join('\n  ')}${draft.kept ? '\n  (it still holds your unpublished edits from before; they are published together with this batch)' : ''}\n`);
  reqs.forEach((r, i) => console.log(fmtRequest(r, i, p) + '\n'));
  if (reqs.some((r) => r.type === 'merge'))
    console.log(`GIT MERGE CONFLICT — how to resolve it:
- For each conflicted file run:  ${CLI} conflict ${q(p)} <file>
  It prints the common ancestor, the LOCAL version (currently in the file) and the REMOTE version.
- Edit the file so it contains the merged text: keep the intent of both sides, combine edits to the same
  passage sensibly, and leave no <<<<<<< / >>>>>>> markers. Do NOT run git commands yourself.
- Your edits appear to the user as tracked changes; the user approves the merge in the app, which commits and pushes.
- If you cannot decide something, ask the user with the message command (below) instead of guessing.
`);
  if (reqs.some((r) => r.type === 'instructions'))
    console.log(`INSTRUCTIONS — the user typed them into the file as {>>instruction<<} at the spot they refer to.
Carry out each one, then delete that {>>…<<} note from the file (its removal is applied automatically).
`);
  if (reqs.some((r) => r.type === 'search'))
    console.log(`SMART SEARCH — the user asks where something is. Read the file, find the matching places and report
them with the results command shown above (exact short quotes, in reading order). Do not edit any file for these.
`);
  console.log(`How to handle them:
1. Edit the DRAFT copies listed above, never the files in the project folder itself (read the draft copy first;
   it is identical to the file when the batch starts). Make focused edits; for a comment, change the selected
   text / its surroundings as the comment asks. Apart from the draft folder, never touch anything inside .collab/.
   The user sees nothing while you work: when you mark the last request of this batch done, all your edits are
   applied to the real files at once and appear in the app as tracked changes to accept or reject.
   If a comment or request is only a question, don't edit: answer it in the done-note and add --answer
   (the app then shows it as a question with its answer):  ${CLI} done ${q(p)} <id> --answer "the answer"
   Markup in the files: {++text++} / {--text--} are the USER's own suggested insertions / deletions and
   {>>text<<} are the user's instructions. Keep {++ ++}/{-- --} marks intact (don't accept, reject or
   rewrite them) unless asked to; edit around them.
   After editing a .tex file, check it still compiles:  ${CLI} compile ${q(p)} <file.tex>  (it compiles your
   draft; fix errors you caused).
2. Group your edits into logical changes. The user accepts or rejects each logical change as one unit, so one
   change that touches several places (renaming a symbol, a definition and its uses, a moved paragraph) must
   be one group, and unrelated edits must be separate groups. After making one logical change, run
     ${CLI} group ${q(p)} <file> "short label of the change" --lines 120-125,300-302
   with the line ranges (in the draft copy as it is now) that this change touched. Without --lines it takes all your
   changes that are not in a group yet, so the simplest way is: edit one logical change, group it, edit the next,
   group it, and so on. Whatever is still ungrouped when you run done becomes one change named after the request.
3. Mark each request handled with a short note that is shown to the user under the comment (the last done of
   the batch publishes your draft, so finish all your edits first):
   ${CLI} done ${q(p)} <id> "what you changed"
   To tell the user something unprompted (a question, a heads-up, a suggestion), send a message:
   ${CLI} message ${q(p)} "text" [--file f.md] [--quote "exact text in the file"]
4. Relaunch the watcher with run_in_background (do not poll or sleep):
   ${CLI} watch ${q(p)}`);
}

function watch(p) {
  L.requireProject(p);
  const wf = L.watcherFile(p);
  const since = Date.now();
  const startPpid = process.ppid;
  const write = (state) =>
    L.atomicWrite(wf, JSON.stringify({ pid: process.pid, state, since: state === 'working' ? Date.now() : since, heartbeat: Date.now() }));
  write('watching');
  let lastBeat = Date.now();

  const stop = () => {
    const w = L.readJSON(wf, null);
    if (w && w.pid === process.pid) write('off');
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', stop);

  setInterval(() => {
    const w = L.readJSON(wf, null);
    if (w && w.pid !== process.pid && w.state === 'watching' && L.pidAlive(w.pid)) {
      console.log(`Another watcher (pid ${w.pid}) took over project ${q(p)}. This one stopped; nothing to do.`);
      process.exit(0);
    }
    if (process.ppid !== startPpid) stop(); // the chat that started us is gone
    const pending = L.listRequests(p).filter((r) => r.status === 'pending');
    if (pending.length) {
      // Let a quick burst of comments arrive together.
      const newest = Math.max(...pending.map((r) => r.created));
      if (Date.now() - newest >= 2500) {
        for (const r of pending) {
          r.status = 'in_progress';
          r.startedAt = Date.now();
          L.saveRequest(p, r);
        }
        write('working');
        printWork(p, pending);
        process.exit(0);
      }
    }
    if (Date.now() - lastBeat >= L.HEARTBEAT_MS) {
      write('watching');
      lastBeat = Date.now();
    }
  }, 1000);
}

// ---------------- remote mode ----------------
// On another machine (e.g. a cloud Claude Code session): `connect <url> <token>` saves the tunnel address of the
// user's paper editor (☁ Remote in the app), and from then on the commands work through it. The project's files
// are copied to ~/paper-editor-remote/<project>/; edit them there. Edits are uploaded before group / compile /
// done / message / results (or with `push`) and show up in the user's editor as tracked changes.
const os = require('os');
const fs = require('fs');
const REMOTE_CONF = path.join(os.homedir(), '.paper-editor-remote.json');
const readRemote = () => { try { return JSON.parse(fs.readFileSync(REMOTE_CONF, 'utf8')); } catch { return null; } };
const mirrorDir = (p) => path.join(os.homedir(), 'paper-editor-remote', p);
async function rcall(conf, method, route, body) {
  let res;
  try {
    res = await fetch(conf.url.replace(/\/+$/, '') + route, {
      method,
      headers: { authorization: `Bearer ${conf.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(90000),
    });
  } catch (e) {
    die(`Cannot reach the paper editor at ${conf.url} (${e.message}). The user's computer may be asleep or the tunnel stopped; ask the user for the current address and token (☁ Remote in the app), then: ${CLI} connect <url> <token>`);
  }
  const t = await res.text();
  let j;
  try { j = JSON.parse(t); } catch { j = { error: t.slice(0, 300) }; }
  if (res.status === 401) die(`The paper editor refused the token. Ask the user for the current one (☁ Remote in the app), then: ${CLI} connect <url> <token>`);
  if (!res.ok) die(j.error || `HTTP ${res.status}`);
  return j;
}
function rmirror(p) {
  const dir = mirrorDir(p), snap = path.join(dir, '.pulled');
  return { dir, snap, file: (f) => path.join(dir, f), pulled: (f) => path.join(snap, f) };
}
function rwrite(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
// Upload edited copies (each compared with what was last downloaded).
async function rpush(conf, p, { quiet = false } = {}) {
  const m = rmirror(p);
  if (!fs.existsSync(m.snap)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(m.snap)) {
    if (!fs.existsSync(m.file(f))) continue;
    const pulled = fs.readFileSync(m.pulled(f), 'utf8'), text = fs.readFileSync(m.file(f), 'utf8');
    if (text === pulled) continue;
    const r = await rcall(conf, 'POST', '/api/remote/push', { project: p, file: f, pulled, text });
    rwrite(m.file(f), r.text);
    rwrite(m.pulled(f), r.text);
    n++;
    if (!quiet) console.log(`Uploaded your edits to ${f}.${r.conflicts ? ` ${r.conflicts} of them clashed with the user's own edits there and were not applied; re-read ${m.file(f)} and redo them if still needed.` : ''}`);
  }
  return n;
}
async function rpull(conf, p) {
  const m = rmirror(p);
  const r = await rcall(conf, 'GET', `/api/remote/files?project=${encodeURIComponent(p)}`);
  for (const x of r.files) { rwrite(m.file(x.name), x.text); rwrite(m.pulled(x.name), x.text); }
  return { ...r, dir: m.dir };
}
const rfix = (text, server, p) => {
  let t = String(text || '');
  if (server.cli) t = t.split(server.cli).join(__filename);
  if (server.projDir) t = t.split(path.join(server.projDir, '.collab', 'draft')).join(mirrorDir(p)).split(server.projDir).join(mirrorDir(p));
  return t;
};
async function remoteMain(conf, cmd, args) {
  const p = args[0];
  switch (cmd) {
    case 'watch': {
      if (!p) die('Usage: watch <project>');
      await rpush(conf, p);
      let r;
      do r = await rcall(conf, 'POST', '/api/remote/watch', { project: p }); while (!r.done);
      const pulled = await rpull(conf, p);
      console.log(rfix(r.output, r, p));
      console.log(`REMOTE MODE — you are connected to the user's paper editor through a tunnel. Your copies of the
project's files are in ${pulled.dir}/ (${pulled.files.map((f) => f.name).join(', ')}); read and edit them there,
never anything else. Your edits are uploaded automatically when you run group, compile, done, message or results
(or upload them yourself with: ${CLI} push ${q(p)}). They go into a draft on the user's side; the user sees
them, as tracked changes, only after the last done of the batch.
If a later watch is stopped from outside (a time limit, the session pausing) instead of ending with requests, do
not relaunch it on your own: tell the user in one line that remote watching stopped and that they can message
you to resume, and end your turn.`);
      return;
    }
    case 'pull': {
      if (!p) die('Usage: pull <project>');
      await rpush(conf, p);
      const r = await rpull(conf, p);
      console.log(`Downloaded ${r.files.map((f) => f.name).join(', ')} to ${r.dir}/`);
      return;
    }
    case 'push': {
      if (!p) die('Usage: push <project>');
      const n = await rpush(conf, p);
      if (!n) console.log('Nothing to upload: your copies are unchanged.');
      return;
    }
    case 'list': case 'requests': case 'done': case 'group': case 'message': case 'compile': case 'results': {
      if (p && cmd !== 'list') await rpush(conf, p);
      let a = args;
      const fi = a.indexOf('--file');
      if (cmd === 'results' && fi >= 0) a = [...a.slice(0, fi), fs.readFileSync(path.resolve(a[fi + 1]), 'utf8'), ...a.slice(fi + 2)];
      const r = await rcall(conf, 'POST', '/api/remote/run', { args: [cmd, ...a] });
      const server = { cli: r.cli, projDir: p ? path.join(path.dirname(path.dirname(r.cli)), 'projects', p) : null };
      if (r.stdout) process.stdout.write(rfix(r.stdout, server, p));
      if (r.stderr) process.stderr.write(rfix(r.stderr, server, p));
      process.exitCode = r.code;
      return;
    }
    default:
      die(`"${cmd}" is not available in remote mode. Available: connect, disconnect, watch, pull, push, list, requests, done, group, message, compile, results.`);
  }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'connect') {
    const [url, token] = args;
    if (!url || !token) die('Usage: connect <url> <token>   (both are shown under ☁ Remote in the paper editor)');
    const conf = { url: url.trim(), token: token.trim() };
    const r = await rcall(conf, 'GET', '/api/remote/ping');
    fs.writeFileSync(REMOTE_CONF, JSON.stringify(conf), { mode: 0o600 });
    console.log(`Connected to the paper editor at ${conf.url}. Projects: ${r.projects.join(', ') || '(none)'}.
From now on the commands of this CLI work remotely. Next: run with run_in_background ->  ${CLI} watch "<project>"`);
    return;
  }
  if (cmd === 'disconnect') {
    try { fs.unlinkSync(REMOTE_CONF); } catch {}
    console.log('Disconnected: the CLI works on local projects again.');
    return;
  }
  const conf = process.env.PAPER_EDITOR_LOCAL ? null : readRemote(); // the server's own runs are always local
  if (conf) return remoteMain(conf, cmd, args);
  switch (cmd) {
    case 'create': {
      const p = args[0] || die('Usage: create <project> [--git <url>]');
      L.checkName(p, 'project name');
      const gi = args.indexOf('--git');
      if (gi > 0) {
        if (!args[gi + 1]) die('Usage: create <project> --git <url>');
        await Git.clone(p, args[gi + 1]);
        console.log(`Cloned ${args[gi + 1]} into project ${q(p)} at ${L.projDir(p)}`);
        console.log(await ensureServer());
        console.log(`Now watch it: run with run_in_background ->  ${CLI} watch ${q(p)}`);
        break;
      }
      const created = L.createProject(p);
      console.log(created ? `Created project ${q(p)} at ${L.projDir(p)}` : `Project ${q(p)} already exists at ${L.projDir(p)}`);
      console.log(await ensureServer());
      console.log(`Now watch it: run with run_in_background ->  ${CLI} watch ${q(p)}`);
      break;
    }
    case 'watch': {
      const p = args[0] || die('Usage: watch <project>');
      if (!L.exists(p)) die(`No project ${q(p)}. Existing: ${L.listProjects().join(', ') || '(none)'}. Create with: ${CLI} create ${q(p)}`);
      await ensureServer();
      watch(p);
      break;
    }
    case 'results': {
      // Smart search answer: locate each quote in the file, store the list on the request and mark it done.
      const [p, id, ...restArgs] = args;
      if (!p || !id) die('Usage: results <project> <id> \'[{"quote": "...", "why": "..."}]\' | --file f.json');
      L.requireProject(p);
      const r = L.getRequest(p, id);
      if (!r) { console.log(`Request ${id} not found (the user may have deleted it). Nothing to do.`); break; }
      const fi = restArgs.indexOf('--file');
      const raw = fi >= 0 ? require('fs').readFileSync(path.resolve(restArgs[fi + 1]), 'utf8') : restArgs.join(' ');
      let list;
      try { list = JSON.parse(raw); } catch (e) { die(`Not valid JSON: ${e.message}`); }
      if (!Array.isArray(list)) die('Expected a JSON list of {"quote", "why"}');
      const text = r.file ? L.readDoc(p, r.file).current : '';
      const norm = (s) => s.replace(/\s+/g, ' ');
      const results = [];
      const missing = [];
      for (const x of list.slice(0, 30)) {
        const quote = String((x && x.quote) || '').trim();
        if (!quote) continue;
        let at = text.indexOf(quote);
        if (at < 0) { // tolerate differences in whitespace / line breaks
          const nt = norm(text), nq = norm(quote), k = nt.indexOf(nq);
          if (k >= 0) { let c = 0, i = 0; while (i < text.length && c < k) { if (/\s/.test(text[i])) { while (i + 1 < text.length && /\s/.test(text[i + 1])) i++; } i++; c++; } at = i; }
        }
        const line = at >= 0 ? text.slice(0, at).split('\n').length : null;
        if (at < 0) missing.push(quote);
        results.push({ quote, why: String((x && x.why) || '').trim(), line });
      }
      r.status = 'done';
      r.results = results;
      r.reply = results.length ? `Found ${results.length} place${results.length > 1 ? 's' : ''}.` : 'Nothing matches.';
      r.doneAt = Date.now();
      L.saveRequest(p, r);
      console.log(`Saved ${results.length} result(s) for ${id}.`);
      if (missing.length) console.log(`Not found verbatim in ${r.file} (fix the quote and run again if you can):\n${missing.map((m) => '  ' + q(m)).join('\n')}`);
      console.log(`Relaunch the watcher with run_in_background: ${CLI} watch ${q(p)}`);
      break;
    }
    case 'done': {
      const [p, id, ...noteArgs] = args;
      if (!p || !id) die('Usage: done <project> <id> [--answer] [note]');
      const isAnswer = noteArgs.includes('--answer');
      const note = noteArgs.filter((x) => x !== '--answer');
      L.requireProject(p);
      const r = L.getRequest(p, id);
      if (!r) console.log(`Request ${id} not found (the user may have deleted it). Nothing to do.`);
      else {
        r.status = 'done';
        r.reply = note.join(' ').trim();
        if (isAnswer) r.answer = true;
        // Changes not yet put in a group become one logical change, named after this request.
        const label = r.reply || r.text || r.type;
        if (!isAnswer) {
          if (L.hasDraft(p)) {
            for (const f of L.draftChanged(p)) L.draftCheckpoint(p, f, { label, request: id });
          } else {
            for (const f of L.listFiles(p)) {
              const n = L.groupChanges(p, f, { label, request: id });
              if (n) console.log(`Grouped ${n} remaining change${n > 1 ? 's' : ''} in ${f} as one change: ${q(label.slice(0, 80))}`);
            }
          }
        }
        r.doneAt = Date.now();
        L.saveRequest(p, r);
        console.log(`Marked ${id} done.`);
      }
      const left = L.listRequests(p).filter((x) => x.status === 'in_progress');
      if (left.length) console.log(`Still in progress: ${left.map((x) => x.id).join(', ')} (your draft is published when the last one is done).`);
      else {
        // The batch is finished: apply the draft to the user's files in one go.
        if (L.hasDraft(p)) {
          const res = L.publishDraft(p, { label: (r && (r.reply || r.text)) || 'Claude\u2019s edits', request: id });
          for (const x of res)
            console.log(`Published your edits to ${x.file}: ${x.changes} change${x.changes === 1 ? '' : 's'} for the user to review.${x.conflicts ? ` ${x.conflicts} of them clashed with what the user typed meanwhile and were dropped; check ${x.file} and tell the user (message command) if something is missing.` : ''}`);
          if (!res.length) console.log('Your draft had no edits; nothing to publish.');
        }
        console.log(`All done. Relaunch the watcher with run_in_background: ${CLI} watch ${q(p)}`);
      }
      break;
    }
    case 'group': {
      // group <project> <file> "label" [--lines 12-30,85]
      const opts = {}, pos = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--lines') opts.lines = args[++i];
        else pos.push(args[i]);
      }
      const [p, f, label] = pos;
      if (!p || !f || !label) die('Usage: group <project> <file> "label" [--lines 12-30,85]');
      L.requireProject(p);
      if (L.hasDraft(p)) {
        const n = L.draftCheckpoint(p, L.checkFile(f), { label, lines: opts.lines || null });
        console.log(n ? `Noted ${opts.lines ? `lines ${opts.lines}` : 'your edits since the last group'} of the draft of ${f} as one change: ${q(label)}.` : `No new edits in the draft of ${f} since the last group.`);
        break;
      }
      const n = L.groupChanges(p, L.checkFile(f), { label, lines: opts.lines || null });
      console.log(n ? `Grouped ${n} change${n > 1 ? 's' : ''} as ${q(label)}.` : `No pending changes ${opts.lines ? `on lines ${opts.lines}` : 'outside groups'} in ${f}.`);
      break;
    }
    case 'message': {
      const opts = {};
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--file' || args[i] === '--quote') opts[args[i].slice(2)] = args[++i];
        else pos.push(args[i]);
      }
      const [p, ...words] = pos;
      const text = words.join(' ').trim();
      if (!p || !text) die('Usage: message <project> "<text>" [--file f.md] [--quote "exact text"]');
      L.requireProject(p);
      const r = { id: L.newId(), type: 'message', from: 'claude', file: opts.file ? L.checkFile(opts.file) : null, text, status: 'unread', created: Date.now() };
      if (opts.quote) {
        const file = r.file || L.listFiles(p)[0];
        const content = L.readText(path.join(L.projDir(p), file)) || '';
        const at = content.indexOf(opts.quote);
        if (at < 0) die(`--quote text not found in ${file}; it must match the file exactly.`);
        Object.assign(r, { file, quote: opts.quote, start: at, end: at + opts.quote.length });
      }
      L.saveRequest(p, r);
      console.log(`Message sent to the user (id=${r.id}). If they reply, the watcher will wake you with it.`);
      break;
    }
    case 'git': {
      const [p, action, arg] = args;
      if (!p || !action) die('Usage: git <project> status|sync|init|connect <url>|auto on|off');
      L.requireProject(p);
      let r;
      if (action === 'init') r = await Git.init(p);
      else if (action === 'connect') r = await Git.connect(p, arg);
      else if (action === 'sync') r = await Git.sync(p);
      else if (action === 'auto') { Git.updateCfg(p, { auto: arg === 'on', paused: false }); r = { auto: arg === 'on' }; }
      else if (action !== 'status') die('Unknown git action');
      if (r) console.log(JSON.stringify(r, null, 2));
      const s = await Git.status(p);
      if (!s.enabled) console.log('Not a git repository. Use: git <project> init   or   git <project> connect <url>');
      else console.log(`branch ${s.branch}${s.remote ? `, remote ${s.remote}` : ', no remote'}; ${s.changed} uncommitted change(s); ahead ${s.ahead}, behind ${s.behind}; auto-sync ${s.auto ? 'on' : 'off'}${s.conflict ? `; MERGE CONFLICT in ${s.conflict.files.join(', ')}` : ''}${s.lastError ? `; last error: ${s.lastError}` : ''}`);
      break;
    }
    case 'conflict': {
      const [p, f] = args;
      if (!p || !f) die('Usage: conflict <project> <file>');
      L.requireProject(p);
      const v = await Git.conflictVersions(p, f);
      if (v.ours == null && v.theirs == null) die(`${f} is not in conflict.`);
      const show = (title, t) => console.log(`===== ${title} =====\n${t == null ? '(file does not exist on this side)' : t}\n`);
      show('COMMON ANCESTOR', v.base);
      show('LOCAL (this computer — currently in the file)', v.ours);
      show('REMOTE (origin)', v.theirs);
      console.log(`Write the merged result into ${L.projDir(p)}/${f}`);
      break;
    }
    case 'baseline': {
      const opts = {}, pos = [];
      for (let i = 0; i < args.length; i++) {
        if (['--git', '--from', '--label'].includes(args[i])) opts[args[i].slice(2)] = args[++i];
        else if (['--current', '--clear', '--all'].includes(args[i])) opts[args[i].slice(2)] = true;
        else pos.push(args[i]);
      }
      const [p, f] = pos;
      if (!p || !f) die('Usage: baseline <project> <file> [--current | --git <rev> | --from <path> | --clear] [--label "name"] [--all]');
      L.requireProject(p);
      const files = opts.all ? L.listFiles(p) : [L.checkFile(f)];
      for (const x of files) {
        if (opts.clear) { L.clearBaseline(p, x); console.log(`Baseline of ${x} removed.`); continue; }
        let text = null, source = null;
        if (opts.current) { text = L.readDoc(p, x).base; source = 'snapshot'; }
        else if (opts.git) { text = await Git.fileAt(p, opts.git, x); source = `git:${opts.git}`; if (text == null) { console.log(`${x} is not in ${opts.git}; skipped.`); continue; } }
        else if (opts.from) { text = require('fs').readFileSync(path.resolve(opts.from), 'utf8'); source = path.basename(opts.from); }
        if (text != null) { L.setBaseline(p, x, text, { label: opts.label || 'Baseline', source }); console.log(`Baseline of ${x} set (${source}).`); }
        const bl = L.readBaseline(p, x);
        if (!bl) { console.log(`${x}: no baseline.`); continue; }
        console.log(`${x}: baseline "${bl.label}"${bl.source ? ` (${bl.source})` : ''}${bl.setAt ? `, set ${new Date(bl.setAt).toISOString()}` : ''}\n  text: ${L.baselinePath(p, x)}`);
      }
      break;
    }
    case 'compile': {
      const variant = args.includes('--diff') ? 'diff' : args.includes('--baseline') ? 'baseline' : 'clean';
      const [p, f] = args.filter((a) => !a.startsWith('--'));
      if (!p || !f) die('Usage: compile <project> <file.tex> [--baseline | --diff]');
      L.requireProject(p);
      // while drafting, compile the draft (into build/draft/, so the user's PDF is not touched)
      const draft = variant === 'clean' && L.hasDraft(p);
      const r = await L.compileTex(p, f, { variant: draft ? 'draft' : variant, force: true });
      if (draft) console.log('Compiling your draft.');
      if (r.root && r.root !== f) console.log(`${f} is part of ${r.root} — compiling ${r.root}.`);
      if (r.ok) console.log(`Compiled OK with ${r.compiler} in ${(r.ms / 1000).toFixed(1)}s -> ${r.pdfPath}`);
      else console.log(`Compilation FAILED${r.compiler ? ` (${r.compiler})` : ''}.`);
      for (const e of r.errors) console.log(`  ${e.kind}${e.line ? ` ${e.file ? e.file + ' ' : ''}line ${e.line}` : ''}: ${e.message}`);
      if (!r.ok && r.output) console.log('--- compiler output (tail) ---\n' + r.output.slice(-2500));
      process.exitCode = r.ok ? 0 : 1;
      break;
    }
    case 'requests': {
      const p = args[0] || die('Usage: requests <project>');
      L.requireProject(p);
      const open = L.listRequests(p).filter((r) => r.type !== 'message' && r.status !== 'done');
      if (!open.length) console.log('No open requests.');
      open.forEach((r, i) => console.log(`${fmtRequest(r, i, p)}\n    status: ${r.status}\n`));
      break;
    }
    case 'list': {
      const ps = L.listProjects();
      if (!ps.length) console.log('No projects yet.');
      for (const p of ps) {
        const open = L.listRequests(p).filter((r) => (r.type === 'message' ? r.status === 'unread' : r.status !== 'done')).length;
        console.log(`${p}  [${L.watchStatus(p).state}]  files: ${L.listFiles(p).join(', ')}  open requests: ${open}`);
      }
      break;
    }
    case 'serve':
      console.log(await ensureServer());
      break;
    default:
      console.log(`Usage:
  ${CLI} create <project>
  ${CLI} watch <project>          (run in background; exits when there is work)
  ${CLI} done <project> <id> [note]
  ${CLI} group <project> <file> "label" [--lines 12-30,85]
  ${CLI} requests <project>
  ${CLI} list
  ${CLI} serve`);
  }
}

main().catch((e) => die(e.message));
