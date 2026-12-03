---
name: usage-check
description: Weekly Claude token usage report from local transcripts. Use when the user says "usage check", "how are my tokens", "weekly usage", or asks where tokens or cost are going.
---

# Usage check

Read-only report on token spend from `~/.claude/projects` transcripts (all projects on this computer). It never changes or sends anything.

Run it with the script in this skill's folder (the base directory shown above). Add `--days N` (default 7); `--compare-days M` compares with the M days before the window:

```bash
python3 -I "<this skill's base directory>/usage_check.py" --days 7 --compare-days 7
```

Show the report in plain language, then name the one or two targets that are missed and the habit that fixes each (fresh session from a handoff, helper agents, fewer screenshots). Don't re-run with extra output.
