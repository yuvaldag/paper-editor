# Paper Editor

A local editor for papers written in **markdown or LaTeX** that you can work on together with
[Claude Code](https://claude.com/claude-code) chats. You write in the browser. Claude chats watch your
project folder, act on the comments you leave, and their edits come back as tracked changes for you to
accept or reject.

Everything is plain files on your disk. The app and the chats talk only through files in each project
folder, so no server or account is involved apart from git remotes you choose to connect.

## Features

- **One rendered editor** (CodeMirror 6 + KaTeX): markdown syntax is hidden except where the cursor is,
  and equations are rendered. Click an equation to edit its source with a live preview, then press Enter.
- **LaTeX documents look like the paper** (a dark page by default; ☾ Dark page / ☀ Light page in the toolbar switches): title block, numbered sections, theorem/proof environments,
  lists, equations numbered across the document, working `\ref` / `\eqref` / `\cite`, footnotes and images.
- **Colored boxes** in markdown: `::: green Optional title` … `:::` (blue, green, yellow, orange, red,
  purple, gray), inserted with the ▢ Box button or by wrapping selected lines.
- **Figures shown inline**: markdown `![caption](fig.png){width=60%}` and LaTeX `\includegraphics` render
  in the editor, including PDF figures (converted with macOS `sips`). Paste or drag an image/PDF into the
  editor to save it in `figures/` and insert the right markdown or `figure` environment.
- **Compile to PDF** with a real LaTeX compiler (Tectonic, latexmk or pdflatex). **Text / Both / PDF** in the toolbar shows the
  text, the text and the PDF side by side, or only the PDF (double-click the PDF to jump to the text). The PDF is kept up to date: whenever the text changes (your edits, Claude's edits, accepted or
  rejected changes) it recompiles within a few seconds, even with the PDF pane closed. Errors are listed with clickable line numbers. Links in the PDF (references, citations, the table of contents) are clickable and jump to their target; with the text shown too, the text follows. Search the PDF with
  🔍 in its header (or ⌘F after clicking in the PDF); matches are highlighted and stepped through with Enter. ⤓ Download saves the PDF shown
  (clean, with changes, or the baseline's).
- **Comments for Claude**: select text and click *Comment*, or send a general request. A chat that
  watches the project wakes up, edits the file, and replies under your comment.
- **Three editing modes**: *Edit* (direct), *Suggest* (your additions in blue, removals in orange, each
  with accept/reject) and *Instruct* (purple notes in the text that you send to Claude, all at once or one at a time from the note's hover bar). Select text, or
  click inside a note or suggestion, to change it into plain text, a suggestion or an instruction.
- **Tracked changes**: a chat never edits your files while it works. It edits a draft copy (`.collab/draft/`), and when it marks the last request of a batch done, the draft is merged into your files in one go (keeping anything you typed meanwhile), so its changes arrive once, already grouped. Claude's insertions and deletions are shown inline; hover one to accept or reject
  it, or step through them one by one with ✓ Accept / ✕ Reject in the review bar, which shows which change you are on (e.g. 3 / 12) and has ⤒ First to jump back to the first one. With the PDF pane open, the PDF follows to the same place. Claude groups its edits into **logical changes**: an edit made in several places (say, renaming a symbol everywhere) is one change with a label, accepted or rejected as a whole, and 📍 in the review bar steps through its places. While such a change is highlighted, every place is outlined and numbered (1/3, 2/3, …; the one shown in solid) and a list under the review bar shows each place in context; ✓ / ✕ *This place* (or *Only 2/3* in the hover bar) decides one place only, leaving the others to review. If you'd rather not review, tick **auto-accept** above the comments: Claude's edits to that project are then accepted as they arrive (off by default; remembered per project in this browser). Your own typing is saved directly, and Claude's edits arriving while you type never move your cursor (a notice offers to jump to the first change).
- **Panes**: drag the edge between any two panes (sidebar, editor, PDF, comments) to resize them; double-click an
  edge for the default size. ◧ and ◨ in the toolbar (or ⇤ / ⇥ in the panes themselves) hide or show the sidebar and the comments pane. Sizes are
  remembered in this browser.
- **Files**: + creates a file, double-click renames it, and ✕ (on hover) deletes it. A deleted file goes to the
  project's `.collab/trash/`, and the notice offers Undo.
- **Go to line**: ↧ Line in the toolbar (or Ctrl+G), type the line number, Enter. The PDF follows.
- **Outline**: sections and subsections (markdown and LaTeX) at the bottom of the sidebar; click to jump
  (with the PDF pane open, the PDF jumps to the same section).
- **Messages from Claude**: a chat can ask you something or flag an issue, optionally pinned to a passage.
- **Git sync** per project: create a local repo, connect a remote or clone one. Sync on click or
  automatically. Merge conflicts are handed to Claude, whose merge you review and approve before it is
  committed and pushed.

## Working with a Claude session on another computer (☁ Remote)

A Claude Code session that does not run on your computer (a cloud session, a remote machine) can also watch a
project. Click **☁ Remote** in the sidebar and **Start remote access**: the app opens a temporary public address
to itself with [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/do-more-with-tunnels/trycloudflare/)
(`brew install cloudflared`) and creates a secret token. Copy the prompt the dialog shows into the remote session.
That session clones this repository, runs `node app/cli.js connect <url> <token>`, and from then on watches
the project as usual; it edits copies of the files, and its edits reach you as tracked changes (merged with
whatever you typed meanwhile).

Through the public address only the remote-chat commands can be reached, and only with the token; the editor
itself stays local. The address and token change every time remote access is started, and it stops when you
click **Stop remote access** or the server stops. Your computer must stay awake. Cloud sessions need network
access to `*.trycloudflare.com` and github.com.

The same from a terminal, without opening the app: `./remote-tunnel.sh [project]` starts the editor if needed
(port `MD_STUDIO_PORT`, else 4478), opens the tunnel, keeps the Mac awake while it is open (`caffeinate`), and
prints and copies the prompt. `./remote-tunnel.sh --status` shows whether it is on (and the prompt again);
`./remote-tunnel.sh --stop` closes it.

## Requirements

- [Node.js](https://nodejs.org) 18 or newer. There are no npm dependencies to install for running the app.
- Optional, for PDFs: [Tectonic](https://tectonic-typesetting.github.io) (`brew install tectonic`)
  or a TeX distribution providing `latexmk` / `pdflatex`.
- Optional, for sync: `git`, with SSH keys or a credential helper for your remote.
- Optional, for ☁ Remote: `cloudflared`.

## Getting started

```bash
node app/server.js
```

Open http://localhost:4477 and create a project with the **+** next to *Projects*.
Projects are stored in `projects/<name>/` (ignored by this repository).

Then open Claude Code in this folder and say **"watch project &lt;name&gt;"**. `CLAUDE.md` explains the
protocol to the chat. It runs `node app/cli.js watch "<name>"` in the background, which uses no tokens
while waiting and wakes the chat only when you send something from the app.

## Command line (used by chats, also handy by hand)

```bash
node app/cli.js list                              # projects, watch status, open requests
node app/cli.js create "<name>" [--git <url>]     # new project, optionally cloned from git
node app/cli.js watch "<name>"                    # block until the app sends requests
node app/cli.js group "<name>" <file> "label" [--lines 12-30,85]  # make edits one logical change
node app/cli.js done "<name>" <id> "note"         # mark a request handled
node app/cli.js message "<name>" "text" [--file f.md] [--quote "exact text"]
node app/cli.js compile "<name>" paper.tex        # build projects/<name>/build/paper.pdf
node app/cli.js git "<name>" status|sync|init|connect <url>|auto on|off
node app/cli.js conflict "<name>" <file>          # base / local / remote versions during a merge
```

## How it works

```
projects/<project>/
  *.md, *.tex              the documents (Claude edits these directly)
  build/                   compiled PDFs
  .collab/base/<file>      last accepted text; the diff against it is shown as tracked changes
  .collab/requests/*.json  comments, requests and messages
  .collab/groups.json      Claude's edits grouped into logical changes
  .collab/draft/           the copy a chat edits while it works; applied to the documents when it is done
  .collab/watcher.json     heartbeat of the watching chat
  .collab/git.json         sync settings and merge state
```

`.collab/` and `build/` are kept out of project repositories via `.git/info/exclude`.

## Rebuilding the editor bundle

The browser editor is prebuilt in `app/public/vendor/`. After changing `app/editor-src/editor.js`, run:

```bash
app/editor-src/build.sh
```

This needs npm. Dependencies are installed in a temporary folder.
