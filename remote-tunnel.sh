#!/usr/bin/env bash
# Remote access for the Paper Editor from the terminal (same as ☁ Remote → Start remote access in the app).
# Starts the editor if it isn't running, opens the cloudflared tunnel, keeps the Mac awake while the tunnel is
# open, and prints (and copies) the prompt to paste into a remote Claude Code session.
#
# Usage (from any folder):
#   ./remote-tunnel.sh [project]   # start; default project: itcs-pearl
#   ./remote-tunnel.sh --status    # is remote access on? (prints the prompt again if it is)
#   ./remote-tunnel.sh --stop      # stop remote access (the editor itself keeps running)
# The editor's port is MD_STUDIO_PORT, else 4478.
set -euo pipefail

cd "$(dirname "$0")"
[ -f app/server.js ] || { echo "app/server.js not found next to this script." >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js is not installed." >&2; exit 1; }

PORT="${MD_STUDIO_PORT:-4478}"
BASE="http://localhost:$PORT"
LOG="$HOME/Library/Logs/paper-editor-$PORT.log"
running() { curl -fsS -m 2 "$BASE/api/ping" 2>/dev/null | grep -q '"paper-editor"'; }
tunnel_pid() { pgrep -f "cloudflared tunnel --no-autoupdate --url http://127.0.0.1:$PORT" | head -1 || true; }

# Prints the prompt for the remote session from a /api/tunnel status (JSON in $1); fails if the tunnel is off.
prompt() {
  STATUS="$1" PROJECT="$2" node -e '
const st = JSON.parse(process.env.STATUS), proj = process.env.PROJECT;
if (!st.running) { console.error("Remote access is off" + (st.error ? ": " + st.error : ".")); process.exit(1); }
console.log(`Clone https://github.com/yuvaldag/paper-editor (if it isn'"'"'t here yet) and help me with my paper project "${proj}" through my paper editor, which runs on my computer.
Read paper-editor/CLAUDE.md for the protocol. Connect to my editor once with:
  node paper-editor/app/cli.js connect ${st.url} ${st.token}
then watch the project (run it in the background, as CLAUDE.md says):
  node paper-editor/app/cli.js watch "${proj}"
Edit only the copies of the project'"'"'s files that the watch output points to; your edits reach me as tracked changes.
If the watch command gets stopped (time limits, the session pausing), don'"'"'t restart it on your own: tell me, and I'"'"'ll message you when I need you.`);
'
}
show() {
  echo
  echo "=================== paste this into the remote Claude session ==================="
  echo "$1"
  echo "=================================================================================="
  if command -v pbcopy >/dev/null; then printf '%s' "$1" | pbcopy && echo "(copied to the clipboard)"; fi
}

case "${1:-}" in
  --stop)
    running || { echo "The editor isn't running on port $PORT; nothing to stop."; exit 0; }
    curl -fsS -m 10 -X POST "$BASE/api/tunnel/stop" >/dev/null
    echo "Remote access stopped (the editor keeps running at $BASE)."
    exit 0 ;;
  --status)
    running || { echo "The editor isn't running on port $PORT."; exit 0; }
    if P="$(prompt "$(curl -fsS -m 5 "$BASE/api/tunnel")" "${2:-itcs-pearl}" 2>&1)"; then
      echo "Remote access is ON."; show "$P"
    else
      echo "$P"
    fi
    exit 0 ;;
  -h|--help)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  -*)
    echo "Unknown option $1 (use --stop, --status or a project name)." >&2; exit 1 ;;
esac

PROJECT="${1:-itcs-pearl}"

if ! running; then
  echo "Starting the editor on $BASE (log: $LOG) ..."
  mkdir -p "$(dirname "$LOG")"
  MD_STUDIO_PORT="$PORT" nohup node app/server.js >"$LOG" 2>&1 </dev/null &
  for _ in $(seq 1 50); do running && break; sleep 0.2; done
  running || { echo "The editor did not start; see $LOG" >&2; exit 1; }
fi

# the project must exist in the editor
curl -fsS -m 5 "$BASE/api/projects" | PROJECT="$PROJECT" node -e '
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const j = JSON.parse(s), list = (Array.isArray(j) ? j : j.projects || []).map((p) => (typeof p === "string" ? p : p.name));
  if (!list.includes(process.env.PROJECT)) { console.error(`No project "${process.env.PROJECT}" in the editor. Projects: ${list.join(", ")}`); process.exit(1); }
});'

command -v cloudflared >/dev/null || [ -x /opt/homebrew/bin/cloudflared ] || [ -x /usr/local/bin/cloudflared ] \
  || { echo "cloudflared is not installed. Install it with:  brew install cloudflared" >&2; exit 1; }

echo "Opening the tunnel (up to 30 s) ..."
STATUS="$(curl -sS -m 40 -X POST "$BASE/api/tunnel/start")"
PROMPT="$(prompt "$STATUS" "$PROJECT")"

# Keep the Mac from sleeping while the tunnel is open (ends by itself when remote access stops). The screen may
# still turn off; closing the lid still sleeps a laptop on battery.
TPID="$(tunnel_pid)"
if command -v caffeinate >/dev/null && [ -n "$TPID" ] && ! pgrep -f "caffeinate -i -w $TPID" >/dev/null; then
  nohup caffeinate -i -w "$TPID" >/dev/null 2>&1 </dev/null &
  echo "Keeping the computer awake while remote access is on (caffeinate)."
fi

show "$PROMPT"
echo "Check it with:  ./remote-tunnel.sh --status      Stop it with:  ./remote-tunnel.sh --stop"
