---
name: dashboard
description: List past keep-warm runs with what each cost and saved, and the totals.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" dashboard --session "${CLAUDE_SESSION_ID}" --data "${CLAUDE_PLUGIN_DATA}"`

Show the Cache Warmer output above to the user in a ```text code block. If the user writes in a language other than English, translate it into that language line by line; otherwise show it verbatim. Do not convert or round any number: keep each one as printed, including a `k` or `M` suffix, and leave clock times, model names, commands and quoted text unchanged. Add nothing of your own.
