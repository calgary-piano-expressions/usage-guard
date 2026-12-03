# usage-guard: keep Claude usage lean

Two things in one plugin:
1. **Long-chat guard (automatic).** Warns Claude when a chat gets long and tells it to write a handoff and move the
   work to a fresh session. It also checks the model and effort when a new task is likely, and warns when you come
   back to a big chat after the cache has expired.
   - 120k context and every 40k after: reminder (once per step).
   - 200k+: "overdue", and the "nearly done, finish here" exception is gone.
   - 250k+: a one-line reminder on every tool call.
   - **350k: hard stop.** From your next message, Claude can only read files, write a `.md` handoff and start a new
     session. A turn already running past 350k is stopped at 400k. Send a message that says just
     **"continue anyway"** to lift the stop for the rest of that chat.
2. **Weekly report (`/usage-check`).** Reads your local transcripts (all projects on your computer) and shows where
   tokens went, with targets: starting context, steps above 150k, idle re-sends, Opus share.

Nothing leaves your computer. The hook reads only counts, timestamps and the model name from your own transcripts.

## What you need
- **Node.js** (LTS, from nodejs.org) for the long-chat guard. Without it the guard stays off, and Claude tells you so
  once per chat.
- **Python 3** for the weekly report. On a Mac, running `python3` once in Terminal offers to install it.

## Starting new sessions: ask or don't ask
By default Claude **offers** a new session and waits for your yes. In your first chat after installing, Claude asks
once whether it may start new sessions on its own. Say yes and it adds this line to `~/.claude/CLAUDE.md`; say no and
nothing changes. You can add or remove the line yourself any time:

> Standing permission (usage-guard): Claude may write a handoff and start a new session whenever a chat gets long or
> needs a different model or effort, without asking first. Live data, pushes, money and anything sent to people
> still need a yes.

It asks only once per computer (it remembers in `~/.claude/usage-guard-setup.json`; delete that file to be asked
again), and not at all if your `CLAUDE.md` already mentions a standing permission.

## Install (once per person)
Easiest: in any Claude Code chat, say

> Install the usage-guard plugin from github.com/calgary-piano-expressions/usage-guard

Or type these two lines yourself, one at a time:

```
/plugin marketplace add calgary-piano-expressions/usage-guard
/plugin install usage-guard@usage-guard-marketplace
```

Then start a new session so the hooks load. Updates: `/plugin marketplace update usage-guard-marketplace`.

**If you used the older hand-installed hook** (`~/.claude/hooks/chat-reminders.js` listed under `"hooks"` in
`~/.claude/settings.json`), remove those entries, or every reminder arrives twice. The plugin notices this and has
Claude offer to remove them.

## Schedule the weekly report (once per person)
Tell Claude: "Create a scheduled task named weekly-usage-check, every Monday at 8am, that runs /usage-check and
explains the result in plain language." It only runs while the app is open and the computer is awake.

## Optional: a project-level rule
In a project's CLAUDE.md add a "Models and effort" section to override the default table in the hook messages
(Opus medium: real data, money, new rules, debugging, audits. Sonnet medium: routine edits with a clear spec.
Haiku low: look-ups and status checks; never Haiku for changes to real data or money).

## Turn it off
- One chat: send "continue anyway" (lifts the hard stop only, until that chat ends).
- Everything: set `USAGE_GUARD_DISABLE=1`, or `/plugin disable usage-guard`.

## Tuning
Numbers are at the top of `plugins/usage-guard/hooks/chat-reminders.js` (SOFT_START, FIRM, OVERDUE, HARD_STOP,
MID_TURN_GRACE, MODEL_EVERY). Your app's baseline context is about 88k, so real work starts from there.
