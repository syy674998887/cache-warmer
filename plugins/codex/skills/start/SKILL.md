---
name: start
description: Analyze the current Codex session's prompt cache, or keep it warm while you are away. Use $cache-warmer:start for the analysis alone, or $cache-warmer:start <time away> to keep warm, with a time away such as 2h or 90m.
---

If the user gave a time away, first check that you have the sleep tool. If you do not, tell the user that the current model cannot keep the cache warm automatically. Do not run the command below, and do not use the shell's sleep or anything else in its place.

Run the command below. `<plugin-root>` is this plugin's root directory, two levels above the directory that holds this SKILL.md. Replace `[time away]` with the duration the user gave, and leave it out if they gave none. Append any `--grace`, `--force` or `--no-awake` the user gave, unchanged, at the end.

```bash
node "<plugin-root>/dist/cli.js" start --provider codex --thread "$CODEX_THREAD_ID" [time away]
```

Show the command's output to the user in a ```text code block. If the user writes in a language other than English, translate it into that language line by line; otherwise show it verbatim. Do not convert or round any number: keep each one as printed, including a `k` or `M` suffix, and leave clock times, model names, commands and quoted text unchanged. Add nothing of your own.

If the last line of the output is a keep-warm plan, `Keep-warm plan: call the sleep tool N times (duration_ms=D)` (`1 time` when N is 1), start keeping warm as soon as you have shown the output. Call the sleep tool with duration_ms set to D. Each time it returns, write no text and call it again, until it has returned N times; then reply with only this sentence, in the user's language: `Keep-warm finished.` Call no other tool while keeping warm. If a sleep is interrupted by a new message from the user, stop keeping warm at once and handle that message. If a sleep returns early and the user has sent no new message, that is not an interruption: call it again, and do not count that return toward N.
