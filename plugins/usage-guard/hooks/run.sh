#!/bin/sh
# usage-guard launcher. Apps started from the Dock often get a short PATH, so look for Node in the usual places.
# Without Node, tell Claude once per chat (so it tells the user) instead of failing on every tool call.
PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.volta/bin:$HOME/.local/bin"
NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ]; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do [ -x "$d/node" ] && NODE="$d/node"; done
fi
if [ -n "$NODE" ]; then exec "$NODE" "$(dirname "$0")/chat-reminders.js"; fi

IN=$(cat)
case "$IN" in *'"hook_event_name":"UserPromptSubmit"'*|*'"hook_event_name": "UserPromptSubmit"'*) ;; *) exit 0 ;; esac
SID=$(printf '%s' "$IN" | sed -n 's/.*"session_id" *: *"\([A-Za-z0-9_-]*\)".*/\1/p' | head -n 1)
F="${TMPDIR:-/tmp}/usage-guard-nonode-${SID:-unknown}"
[ -e "$F" ] && exit 0
: > "$F" 2>/dev/null
printf '%s' '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"usage-guard is installed but inactive: Node.js was not found on this computer, so the long-chat reminders and hard stop are off. Tell the user in one line that installing Node.js (LTS, from nodejs.org) and restarting Claude turns it on."}}'
exit 0
