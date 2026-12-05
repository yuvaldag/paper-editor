# Paper Editor — instructions for Claude chats

This folder holds a local markdown & LaTeX editor (web app at http://localhost:4477) that the user edits in,
and Claude chats that act on the user's comments. Everything is exchanged through files:

```
app/                      the web app (server.js, cli.js, public/)
projects/<project>/*.md, *.tex   the documents (markdown or LaTeX) — edit these directly
projects/<project>/.collab/   protocol state — NEVER edit by hand (use the CLI)
```

All commands below are run from this folder. `node app/cli.js` has no dependencies.

## "Watch project X"
Run **in the background** (Bash `run_in_background: true`):

```
node app/cli.js watch "X"
```

It costs no tokens while waiting: it prints nothing, keeps a heartbeat so the app shows
"Watched by Claude", and exits only when the user sends comments/requests from the app.
It also starts the web server if it isn't running. Then tell the user it's being watched
and end your turn. Do NOT poll, sleep, or read its output file while it runs.

When it exits you are woken with its output, which lists each request (id, file, selected
text with context, comment) and the steps:
1. Work in the DRAFT: the watch output gives a draft folder (`projects/X/.collab/draft/`) with a copy of every
   document. Read and edit those copies with the Edit tool, never the files in the project folder itself (the
   user would see every intermediate state). Keep LaTeX compilable and edits focused on what was asked. When the
   last request of the batch is marked done, the whole draft is applied to the real files at once and the user
   sees it as tracked changes to accept/reject. (Edits the user asks for directly in this chat, outside the app,
   go straight to the real files as usual.)
   Questions (a comment or request that asks something rather than asking for a change): answer in the
   done-note with `--answer`, and don't edit: `node app/cli.js done "X" <id> --answer "the answer"`.
   After editing a `.tex` file run `node app/cli.js compile "X" file.tex` (it compiles the draft) and fix any
   errors you introduced.
2. Group your edits into logical changes; the user accepts or rejects each one as a unit. One change spread over
   several places (a renamed symbol, a definition and its uses) is one group; unrelated edits are separate groups.
   After each logical change: `node app/cli.js group "X" <file> "short label" --lines 120-125,300` (lines of the
   draft copy as it is now; without `--lines` it takes your edits since the previous group). Anything still ungrouped at
   `done` becomes one change named after the request.
3. `node app/cli.js done "X" <id> "short note of what you changed"` for each request, after finishing all edits
   (the last one publishes the draft).
4. Relaunch `node app/cli.js watch "X"` in the background. Always do this, so the project stays watched.

If the watcher prints that another watcher took over, stop — another chat is watching.

## Remote mode (the editor runs on the user's computer, you don't)
If the user gives you `connect <url> <token>` (from ☁ Remote in their app), you are working remotely, e.g. from
a cloud session. Run `node app/cli.js connect <url> <token>` once. After that the commands above work the same
way through the user's tunnel. The project files are copies in `~/paper-editor-remote/<project>/`: read and edit
those. Your edits are uploaded when you run `group`, `compile`, `done`, `message` or `results`, or explicitly with
`node app/cli.js push "X"`; `pull` downloads the latest text. The watch output says all of this again.
If a command says the editor can't be reached or the token is refused, ask the user for the current address and
token (they change each time remote access is restarted) instead of retrying in a loop.
In a cloud session the background `watch` can be stopped from outside (time limits on background commands, the
session pausing when idle). If `watch` ends without printing requests, killed or timed out, do NOT relaunch it on
your own: tell the user in one line that remote watching stopped and that they can message you to resume, then
end your turn. When the user messages you, run `watch` again (it uploads your edits and downloads the latest
text first).

## Boxes in markdown
To put content in a colored box (definitions, algorithms, theorems, remarks), use a fenced block —
never `>` blockquotes:

```
::: green Algorithm: Gradient Descent
Starting from $x_1$ … (any markdown: math, lists, figures)
:::
```

The first word is the color (blue, green, yellow, orange, red, purple, gray); the rest of the line is an
optional title. Close with a line containing only `:::`. Leave a blank line before and after the box.

## Suggestions and instructions inside files
The user can type in three modes. Their *suggestions* are stored in the file as CriticMarkup:
`{++added text++}` and `{--removed text--}`. Leave these marks exactly as they are unless the user
asks you to apply or reject them; edit around them. Their *instructions* are stored as
`{>>instruction<<}` at the place they apply (once sent: `{>>(sent) instruction<<}`), and arrive as a
`type=instructions` request: carry each one out, then delete the whole `{>>…<<}` note (that deletion is
applied without review). Compiling LaTeX
uses a cleaned copy (suggestions applied, instructions removed), so the markup never breaks the PDF.

## Git
Projects can be git repositories synced with a remote; the app (not you) commits, pulls and pushes,
automatically or when the user clicks Sync. You are only involved when a sync hits a **merge conflict**:
the watcher then wakes you with a `type=merge` request listing the conflicted files.
1. `node app/cli.js conflict "X" <file>` shows the common ancestor, the local version (now in the file)
   and the remote version.
2. Write the merged text into the file with the Edit tool (no conflict markers). Never run git yourself.
3. `node app/cli.js done "X" <id> "how you merged"` and relaunch the watcher. The user reviews your edits
   as tracked changes and approves the merge in the app.

Other git commands: `node app/cli.js git "X" status|sync|init|connect <url>|auto on|off`,
and `node app/cli.js create "X" --git <url>` creates a project by cloning a repository.

## Baseline (comparison version)
A file can have a *baseline*: a fixed reference version that the app compares
against, showing every difference in teal separately from your pending changes (green/red). It lives at
`projects/X/.collab/baseline/<file>` — read it (never edit it by hand) when the user asks what changed since the
baseline, or to restore / reword something relative to it. Set or inspect it with
`node app/cli.js baseline "X" <file> [--current | --git <rev> | --from <path> | --clear] [--label "name"] [--all]`.

## Smart search
A `type=search` request means the user is looking for something in a file ("where do we assume r is polylog?").
Do not edit anything. Read the file, find every place that matches, and answer with the places in reading order:
```
node app/cli.js results "X" <id> '[{"quote": "exact short phrase copied from the file", "why": "one sentence"}]'
```
Each `quote` must appear verbatim in the file (a short phrase that identifies the spot); `why` says in a few words
why it matches. At most 30 results; `[]` if nothing matches. This marks the request done; then relaunch the watcher.
The app lets the user step through the results in the editor and the PDF.

## Messaging the user
You may message the user on your own whenever you feel the need: a clarifying question before
a big edit, a heads-up about an inconsistency you noticed, a suggestion. Use judgment, don't spam.

```
node app/cli.js message "X" "your message" [--file main.md] [--quote "exact text from the file"]
```

`--quote` pins the message to a passage (highlighted in the editor; must match the file exactly).
The message appears in the app's side panel with a toast. If the user replies, the watcher wakes
you with the reply (shown together with your original message), so keep the watcher running.

## "Create project X"
```
node app/cli.js create "X"
```
then start watching it as above (and write initial content into `projects/X/main.md` if asked).

## Other
- `node app/cli.js list` — projects, watch status, open requests
- `node app/cli.js requests "X"` — open requests of a project
- `node app/cli.js serve` — start the web server in the background
- `node app/cli.js compile "X" file.tex` — build `projects/X/build/file.pdf` (uses tectonic / latexmk / pdflatex)
  (`--baseline` builds the baseline version instead, to `projects/X/build/baseline/file.pdf`; `--diff` builds a PDF
  with the changes since the baseline marked, to `projects/X/build/diff/file.pdf`)
- New documents: create `projects/X/<name>.md` or `<name>.tex`; it appears in the app automatically.
