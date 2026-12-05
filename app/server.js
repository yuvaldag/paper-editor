'use strict';
// Local web server for Paper Editor. No dependencies: `node app/server.js`
const http = require('http');
const fs = require('fs');
const path = require('path');
const L = require('./lib');
const { execFile } = require('child_process');
const Git = require('./git');
const Synctex = require('./synctex');
const Remote = require('./remote');

const PUBLIC = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

// Version of the web app = latest change time of its files. Used to cache-bust script URLs and to tell
// open pages that a newer version is available.
let versionCache = { at: 0, v: '' };
function appVersion(fresh = false) {
  if (!fresh && Date.now() - versionCache.at < 2000) return versionCache.v;
  let latest = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'fonts' || e.name.startsWith('.')) continue;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else latest = Math.max(latest, fs.statSync(f).mtimeMs);
    }
  };
  try { walk(PUBLIC); } catch {}
  versionCache = { at: Date.now(), v: Math.round(latest).toString(36) };
  return versionCache.v;
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-App-Version': appVersion() });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      d += c;
      if (d.length > 20e6) {
        reject(L.httpErr(413, 'Too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(d ? JSON.parse(d) : {});
      } catch {
        reject(L.httpErr(400, 'Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}
function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const fp = path.normalize(path.join(PUBLIC, rel));
  if (!fp.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(fp, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    // Fonts never change; everything else must always be fetched fresh.
    const cache = rel.includes('/fonts/') ? 'public, max-age=604800' : 'no-store, must-revalidate';
    if (rel === 'index.html') {
      // Stamp every script / stylesheet URL with the app version so a reload can never use stale copies.
      const v = appVersion(true);
      data = Buffer.from(
        data.toString('utf8')
          .replace(/(src|href)="((?:vendor\/)?[\w./-]+\.(?:js|css))"/g, `$1="$2?v=${v}"`)
          .replace('<head>', `<head>\n  <meta name="app-version" content="${v}">`)
      );
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': cache });
    res.end(data);
  });
}
const TEX_TEMPLATE = `\\documentclass{article}
\\usepackage{amsmath, amssymb}

\\title{Untitled}
\\author{}

\\begin{document}
\\maketitle

\\section{Introduction}

\\end{document}
`;
const str = (v, max = 100000) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? v : null);

function readRaw(req, limit = 30e6) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(L.httpErr(413, 'File too large (max 30 MB)')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// PDF figures can't be shown by <img>: convert the first page to PNG with macOS `sips` (cached).
function figureAsImage(p, fp) {
  return new Promise((resolve) => {
    const st = fs.statSync(fp);
    const cache = path.join(L.projDir(p), 'build', '.figcache', `${L.hash(fp + st.mtimeMs)}.png`);
    if (fs.existsSync(cache)) return resolve(cache);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    execFile('sips', ['-s', 'format', 'png', '-Z', '1800', fp, '--out', cache], { timeout: 30000 }, (err) =>
      resolve(!err && fs.existsSync(cache) ? cache : null)
    );
  });
}
const FIG_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf'];

async function handleApi(req, res, parts, url) {
  const m = req.method;

  if (parts[1] === 'ping') return send(res, 200, { ok: true, app: 'paper-editor' });

  // Remote access (see remote.js). /api/tunnel: start / stop the tunnel (only from this computer).
  if (parts[1] === 'tunnel') {
    if (m === 'GET') return send(res, 200, Remote.status());
    if (parts[2] === 'start' && m === 'POST') return send(res, 200, await Remote.start());
    if (parts[2] === 'stop' && m === 'POST') return send(res, 200, Remote.stop());
  }
  if (parts[1] === 'remote') {
    if (parts[2] === 'ping') return send(res, 200, { ok: true, app: 'paper-editor', projects: L.listProjects() });
    if (parts[2] === 'watch' && m === 'POST') { const b = await readBody(req); return send(res, 200, await Remote.watch(str(b.project))); }
    if (parts[2] === 'files' && m === 'GET') return send(res, 200, Remote.files(url.searchParams.get('project') || ''));
    if (parts[2] === 'push' && m === 'POST') {
      const b = await readBody(req);
      return send(res, 200, Remote.push(str(b.project), str(b.file), str(b.pulled, 30e6), str(b.text, 30e6)));
    }
    if (parts[2] === 'run' && m === 'POST') { const b = await readBody(req); return send(res, 200, await Remote.run(b.args)); }
  }
  if (parts[1] === 'compiler') { const c = L.findCompiler(); return send(res, 200, { name: c ? c.name : null }); }

  if (parts[1] === 'projects' && parts.length === 2) {
    if (m === 'GET')
      return send(
        res,
        200,
        L.listProjects().map((p) => ({
          name: p,
          watch: L.watchStatus(p),
          open: L.listRequests(p).filter((r) => (r.type === 'message' ? r.status === 'unread' : r.status !== 'done')).length,
        }))
      );
    if (m === 'POST') {
      const b = await readBody(req);
      const name = L.checkName(str(b.name).trim(), 'project name');
      if (L.exists(name)) throw L.httpErr(409, `Project "${name}" already exists`);
      if (str(b.git).trim()) return send(res, 200, await Git.clone(name, str(b.git).trim()));
      L.createProject(name);
      if (b.initGit) await Git.init(name);
      return send(res, 200, { name });
    }
  }

  if (parts[1] === 'p' && parts[2]) {
    const p = parts[2];
    L.requireProject(p);
    const rest = parts.slice(3);

    if (rest[0] === 'state' && m === 'GET') {
      const files = L.listFiles(p).map((f) => {
        const d = L.readDoc(p, f);
        const bl = L.readText(L.baselinePath(p, f));
        return { name: f, hash: L.hash(d.current), baseHash: L.hash(d.base), pending: d.current !== d.base, baselineHash: bl == null ? null : L.hash(bl), groupsHash: L.hash(JSON.stringify(L.readGroups(p, f))) };
      });
      return send(res, 200, { files, watch: L.watchStatus(p), requests: L.listRequests(p), git: Git.cachedStatus(p) });
    }

    if (rest[0] === 'git' && rest.length === 1) {
      if (m === 'GET') return send(res, 200, await Git.status(p));
      if (m === 'POST') {
        const b = await readBody(req);
        let r;
        switch (b.action) {
          case 'init': r = await Git.init(p); break;
          case 'connect': r = await Git.connect(p, str(b.url)); break;
          case 'sync': r = await Git.sync(p); break;
          case 'complete': r = await Git.completeMerge(p); break;
          case 'abort': r = await Git.abortMerge(p); break;
          case 'author': r = await Git.setAuthor(p, str(b.name), str(b.email)); break;
          case 'settings': {
            const patch = {};
            if (typeof b.auto === 'boolean') { patch.auto = b.auto; patch.paused = false; }
            if (Number.isFinite(b.interval)) patch.interval = Math.max(30, Math.min(3600, Math.round(b.interval)));
            Git.updateCfg(p, patch);
            r = { ok: true };
            break;
          }
          default: throw L.httpErr(400, 'Unknown git action');
        }
        return send(res, 200, { result: r, status: await Git.status(p) });
      }
    }

    // Recent commits, to pick one as the baseline.
    if (rest[0] === 'git' && rest[1] === 'log' && m === 'GET') {
      const f = url.searchParams.get('file');
      return send(res, 200, await Git.log(p, f ? L.checkFile(f) : null));
    }

    // SyncTeX: PDF position <-> source line, for a PDF built by compile (`pdf` = its name under build/, e.g. diff/main.pdf).
    //   ?pdf&page&x&y      -> { file, line, variant }   (x, y in PDF points from the page's top-left corner)
    //   ?pdf&file&line     -> { page, x, y }
    if (rest[0] === 'synctex' && m === 'GET') {
      const pdf = url.searchParams.get('pdf') || '';
      if (!/^(?:(?:baseline|diff)\/)?[\p{L}\p{N}_\- .]+\.pdf$/u.test(pdf)) throw L.httpErr(400, 'Bad pdf');
      const stem = path.join(L.projDir(p), 'build', pdf.replace(/\.pdf$/, ''));
      const data = Synctex.load(stem + '.synctex.gz') || Synctex.load(stem + '.synctex');
      const sync = L.readJSON(stem + '.syncmap.json', null);
      if (!data || !sync) throw L.httpErr(404, 'No position data for this PDF yet — compile it again.');
      const texs = L.listFiles(p).filter((x) => x.endsWith('.tex'));
      const nameOf = (tag) => {
        const full = data.inputs[tag];
        if (!full) return null;
        const base = path.basename(full.replace(/\/\.\//g, '/'));
        const inProject = path.resolve(full).startsWith(L.projDir(p) + path.sep) || path.isAbsolute(full) === false;
        return inProject && texs.includes(base) ? base : null;
      };
      if (url.searchParams.has('page')) {
        const hit = Synctex.edit(data, +url.searchParams.get('page'), +url.searchParams.get('x'), +url.searchParams.get('y'), (t) => !!nameOf(t));
        const at = hit && L.toSource(sync, nameOf(hit.tag), hit.line);
        if (!at) throw L.httpErr(404, 'No source found there');
        return send(res, 200, { ...at, variant: sync.variant });
      }
      const file = L.checkFile(url.searchParams.get('file') || '');
      const to = L.fromSource(sync, file, +url.searchParams.get('line') || 1);
      const tags = new Set(Object.keys(data.inputs).filter((t) => to && nameOf(t) === to.file));
      const pos = to && tags.size ? Synctex.view(data, tags, to.line) : null;
      if (!pos) throw L.httpErr(404, 'That line is not in this PDF');
      return send(res, 200, pos);
    }

    // Built PDFs and images referenced by documents (read-only, inside the project folder only).
    if ((rest[0] === 'pdf' || rest[0] === 'asset') && rest.length >= 2 && m === 'GET') {
      const root = rest[0] === 'pdf' ? path.join(L.projDir(p), 'build') : L.projDir(p);
      let fp = path.normalize(path.join(root, ...rest.slice(1)));
      if (!fp.startsWith(root + path.sep) || fp.includes(`${path.sep}.collab`)) throw L.httpErr(403, 'forbidden');
      if (rest[0] === 'asset' && !FIG_EXT.includes(path.extname(fp).toLowerCase()))
        fp = FIG_EXT.map((e) => fp + e).find((x) => fs.existsSync(x)) || fp;
      if (rest[0] === 'asset' && url.searchParams.get('as') === 'img' && /\.(pdf|eps|ps)$/i.test(fp) && fs.existsSync(fp)) {
        const png = await figureAsImage(p, fp);
        if (!png) throw L.httpErr(415, 'Could not convert this figure to an image');
        fp = png;
      }
      const type = MIME[path.extname(fp).toLowerCase()];
      if (!type || !fs.existsSync(fp)) throw L.httpErr(404, 'not found');
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      return fs.createReadStream(fp).pipe(res);
    }

    // Upload a figure (pasted or dropped into the editor) into <project>/figures/.
    if (rest[0] === 'upload' && m === 'POST') {
      let name = String(url.searchParams.get('name') || 'figure.png').split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+/, '') || 'figure.png';
      const ext = path.extname(name).toLowerCase();
      if (!FIG_EXT.includes(ext)) throw L.httpErr(400, 'Only images (png, jpg, gif, webp, svg) and PDF figures can be added');
      const data = await readRaw(req);
      if (!data.length) throw L.httpErr(400, 'Empty file');
      const dir = path.join(L.projDir(p), 'figures');
      fs.mkdirSync(dir, { recursive: true });
      const stem = name.slice(0, -ext.length);
      for (let k = 2; fs.existsSync(path.join(dir, name)); k++) name = `${stem}-${k}${ext}`;
      fs.writeFileSync(path.join(dir, name), data);
      return send(res, 200, { path: `figures/${name}` });
    }

    if (rest[0] === 'files' && rest.length === 1 && m === 'POST') {
      const b = await readBody(req);
      let f = str(b.name).trim();
      if (!/\.(md|tex)$/.test(f)) f += '.md';
      const content = str(b.content) || (f.endsWith('.tex') ? TEX_TEMPLATE : '');
      L.createFile(p, L.checkFile(f), content);
      return send(res, 200, { name: f });
    }

    if (rest[0] === 'file' && rest[1]) {
      const f = L.checkFile(rest[1]);
      if (rest.length === 2 && m === 'GET') {
        const d = L.readDoc(p, f);
        const bl = L.readBaseline(p, f);
        const groups = L.readGroups(p, f);
        return send(res, 200, { ...d, hash: L.hash(d.current), baseHash: L.hash(d.base), baseline: bl, baselineHash: bl ? L.hash(bl.text) : null, groups, groupsHash: L.hash(JSON.stringify(groups)) });
      }
      // The baseline (reference version) that changes are shown against.
      //   source 'accepted': the file's accepted text now · 'text': given text · 'git': the file at commit `rev`
      //   all: true -> do the same for every file of the project (not for 'text')
      if (rest[2] === 'baseline' && m === 'POST') {
        const b = await readBody(req);
        const label = str(b.label, 200).trim();
        const files = b.all && b.source !== 'text' ? L.listFiles(p) : [f];
        const done = [], missing = [];
        for (const x of files) {
          let text;
          if (b.source === 'accepted') text = L.readDoc(p, x).base;
          else if (b.source === 'text') text = str(b.text, 20e6);
          else if (b.source === 'git') text = await Git.fileAt(p, str(b.rev, 200), x);
          else throw L.httpErr(400, 'Unknown baseline source');
          if (text == null) { missing.push(x); continue; }
          L.setBaseline(p, x, text, { label: label || 'Baseline', source: b.source === 'git' ? `git:${str(b.rev, 200)}` : b.source === 'text' ? str(b.fileName, 200) || 'pasted text' : 'snapshot' });
          done.push(x);
        }
        if (!done.length) throw L.httpErr(404, b.source === 'git' ? `${f} does not exist in that commit` : 'Nothing to set');
        return send(res, 200, { ok: true, files: done, missing });
      }
      if (rest[2] === 'baseline' && m === 'DELETE') {
        if (url.searchParams.get('all') === '1') for (const x of L.listFiles(p)) L.clearBaseline(p, x);
        else L.clearBaseline(p, f);
        return send(res, 200, { ok: true });
      }
      // The user's own edits: not tracked, written to both current and base.
      if (rest[2] === 'save' && m === 'POST') {
        const b = await readBody(req);
        const content = str(b.content, 20e6);
        const d = L.readDoc(p, f);
        if (L.hash(d.current) !== b.expect || d.current !== d.base) {
          const conflictFile = L.saveConflict(p, f, content);
          return send(res, 409, { error: 'conflict', conflictFile });
        }
        L.writeDoc(p, f, content, content);
        Git.noteEdit(p);
        return send(res, 200, { hash: L.hash(content) });
      }
      if (rest[2] === 'compile' && m === 'POST')
        return send(res, 200, await L.compileTex(p, f, {
          variant: url.searchParams.get('variant') || (url.searchParams.get('baseline') === '1' ? 'baseline' : 'clean'),
          force: url.searchParams.get('force') === '1',
        }));
      // Delete a file (moved to .collab/trash, see L.deleteFile) and undo it.
      if (rest.length === 2 && m === 'DELETE') {
        const trash = L.deleteFile(p, f);
        Git.noteEdit(p);
        return send(res, 200, { ok: true, trash });
      }
      if (rest[2] === 'restore' && m === 'POST') {
        const b = await readBody(req);
        L.restoreFile(p, f, str(b.trash));
        Git.noteEdit(p);
        return send(res, 200, { ok: true });
      }
      if (rest[2] === 'rename' && m === 'POST') {
        const b = await readBody(req);
        let name = str(b.name).trim();
        if (!/\.(md|tex)$/i.test(name)) name += f.endsWith('.tex') ? '.tex' : '.md';
        name = name.replace(/\.(md|tex)$/i, (x) => x.toLowerCase());
        L.renameFile(p, f, L.checkFile(name));
        Git.noteEdit(p);
        return send(res, 200, { name });
      }
      // Accept / reject Claude's tracked changes.
      if (rest[2] === 'resolve' && m === 'POST') {
        const b = await readBody(req);
        const d = L.readDoc(p, f);
        if (L.hash(d.current) !== b.expectCurrent || L.hash(d.base) !== b.expectBase)
          return send(res, 409, { error: 'The file changed meanwhile' });
        const nb = str(b.base, 20e6), nc = str(b.current, 20e6);
        L.writeDoc(p, f, nb, nc);
        Git.noteEdit(p);
        return send(res, 200, { ok: true, hash: L.hash(nc), baseHash: L.hash(nb) });
      }
    }

    if (rest[0] === 'requests') {
      if (rest.length === 1 && m === 'POST') {
        const b = await readBody(req);
        const r = {
          id: L.newId(),
          type: ['comment', 'instructions', 'search'].includes(b.type) ? b.type : 'request',
          file: b.file ? L.checkFile(b.file) : null,
          text: str(b.text, 20000).trim(),
          status: 'pending',
          created: Date.now(),
        };
        if (r.type === 'comment') {
          Object.assign(r, {
            quote: str(b.quote, 20000),
            start: num(b.start),
            end: num(b.end),
            line: num(b.line),
            prefix: str(b.prefix, 400),
            suffix: str(b.suffix, 400),
          });
          if (!r.quote) throw L.httpErr(400, 'A comment needs selected text');
        }
        if (r.type === 'instructions') {
          r.items = (Array.isArray(b.items) ? b.items : []).slice(0, 50).map((x) => ({
            text: str(x && x.text, 5000).trim(), line: num(x && x.line), before: str(x && x.before, 400), after: str(x && x.after, 400),
          })).filter((x) => x.text);
          if (!r.items.length) throw L.httpErr(400, 'No instructions');
        }
        if (!r.text) throw L.httpErr(400, 'Empty message');
        if (r.type === 'search') {
          // Smart search: the chat finds places, it does not edit. The how-to is part of the text, so that a
          // watcher started before this feature existed still passes it on to the chat.
          if (!r.file) throw L.httpErr(400, 'A search needs a file');
          r.prompt = r.text;
          r.text = `SMART SEARCH (find, do not edit any file). In ${r.file}, find the places that match: ${JSON.stringify(r.prompt)}\n` +
            `Report them, in reading order (at most 30), with:\n` +
            `  node ${JSON.stringify(path.join(__dirname, 'cli.js'))} results ${JSON.stringify(p)} ${r.id} '[{"quote": "exact text copied from the file, a short unique phrase", "why": "one short sentence"}, …]'\n` +
            `This also marks the request done (an empty list [] means nothing matches). Then relaunch the watcher.`;
        }
        if (b.replyTo) {
          const m = L.getRequest(p, b.replyTo);
          if (m) {
            r.replyTo = m.id;
            r.replyToText = m.text;
            m.status = 'read';
            L.saveRequest(p, m);
          }
        }
        L.saveRequest(p, r);
        return send(res, 200, r);
      }
      if (rest.length === 2 && m === 'POST') {
        const b = await readBody(req);
        const r = L.getRequest(p, rest[1]);
        if (!r) throw L.httpErr(404, 'No such item');
        if (r.type !== 'message' || !['read', 'unread'].includes(b.status)) throw L.httpErr(400, 'Only messages can be marked read');
        r.status = b.status;
        L.saveRequest(p, r);
        return send(res, 200, r);
      }
      if (rest.length === 2 && m === 'DELETE') {
        L.deleteRequest(p, rest[1]);
        return send(res, 200, { ok: true });
      }
    }
  }
  send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    // Through the tunnel: only the remote API, and only with the token.
    if (Remote.isRemote(req)) {
      if (parts[0] !== 'api' || parts[1] !== 'remote') return send(res, 404, { error: 'not found' });
      if (!Remote.tokenOk(req)) return send(res, 401, { error: 'Missing or wrong token. Get the current one from the ☁ Remote dialog in the paper editor.' });
    }
    if (parts[0] === 'api') await handleApi(req, res, parts, url);
    else serveStatic(url.pathname, res);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.message });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${L.PORT} is already in use (Paper Editor is probably already running): http://localhost:${L.PORT}`);
    process.exit(0);
  }
  throw e;
});
server.listen(L.PORT, '127.0.0.1', () => {
  console.log(`Paper Editor running at http://localhost:${L.PORT}`);
  Git.startAutoSync();
});
