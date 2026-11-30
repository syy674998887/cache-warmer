---
name: start
description: Without arguments, analyze this session's prompt cache (time left, what keeping warm and a cold resume each cost, the break-even point). With a time away such as 2h or 90m, keep the cache warm while you are away, only if that is cheaper than a cold resume. Takes --grace 45m, --force and --no-awake.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" start --provider claude --session "${CLAUDE_SESSION_ID}" --data "${CLAUDE_PLUGIN_DATA}" $ARGUMENTS`

Show the Cache Warmer output above to the user in a ```text code block. If the user writes in a language other than English, translate it into that language line by line; otherwise show it verbatim. Do not convert or round any number: keep each one as printed, including a `k` or `M` suffix, and leave clock times, model names, commands and quoted text unchanged. Add nothing of your own.
