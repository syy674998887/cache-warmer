---
name: stop
description: Stop this session's prompt cache keep-warm run and show its summary.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" stop --session "${CLAUDE_SESSION_ID}" --data "${CLAUDE_PLUGIN_DATA}"`

Tell the user the Cache Warmer output above. If the user writes in a language other than English, translate it into that language; otherwise give it verbatim. Do not convert or round any number: keep each one as printed, including a `k` or `M` suffix, and leave clock times, model names, commands and quoted text unchanged. Add nothing of your own.
