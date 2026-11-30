---
name: dashboard
description: List past Codex keep-warm runs with what each cost and saved, and the totals. Use $cache-warmer:dashboard.
---

Run the command below. `<plugin-root>` is this plugin's root directory, two levels above the directory that holds this SKILL.md.

```bash
node "<plugin-root>/dist/cli.js" dashboard --provider codex --thread "$CODEX_THREAD_ID"
```

Show the command's output to the user in a ```text code block. If the user writes in a language other than English, translate it into that language line by line; otherwise show it verbatim. Do not convert or round any number: keep each one as printed, including a `k` or `M` suffix, and leave clock times, model names, commands and quoted text unchanged. Add nothing of your own.
