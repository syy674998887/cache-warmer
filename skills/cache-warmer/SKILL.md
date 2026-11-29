---
name: cache-warmer
description: Keeps a Claude Code or Codex session's prompt cache warm while the user is away, when that costs less than a cold resume. Use when the user is stepping away from a long session and wants it kept warm ("keep the cache warm for 2h", "I'll be back in 90 minutes, keep this session warm"), asks whether keeping warm would pay off, wants to stop keeping warm, or asks what a keep-warm run cost and saved.
argument-hint: "[time away, e.g. 2h] [--grace 45m] [--force] [--no-awake]"
---

# Cache Warmer

A session's prompt cache expires when the session sits idle, and the next message then pays to process the whole conversation again. One small request before each expiry keeps the cache alive for a fraction of that price. This skill works out whether that is cheaper for the time the user will be away and, if it is, keeps the cache warm.

It works in Claude Code (interactive sessions, with scheduled tasks) and in Codex (GPT-6 series models, with the `sleep` tool). In any other agent, say that Cache Warmer does not support it, and stop.

## Scripts

The numbers come from three scripts in this skill's `scripts/` folder. Run them with `node` (Node.js 22 or later), exactly as shipped.

| Script | Use |
|---|---|
| `claude-code.mjs` | Analysis and plan in Claude Code |
| `codex.mjs` | Analysis and plan in Codex |
| `summary.mjs` | What a run cost and saved, in either |

Each script reads only token counts, timestamps, record types and the beta names of requests from the current session's own log (the Claude Code transcript or the Codex rollout), never message text or credentials. None makes a network request or writes a file. On macOS the two plan scripts start the system's `caffeinate` for the planned time, so that idle sleep does not interrupt a run; `--no-awake` turns that off.

## Showing output

Show a script's output to the user in a `text` code block. If the user writes in a language other than English, translate it line by line; otherwise show it as printed. Keep every number as printed, including a `k` or `M` suffix, and leave clock times, model names, options and quoted text unchanged. Add no commentary of your own.

## 1. Analyze or start

The user gives an optional time away (`2h`, `90m`, `1h30m`) and optional flags: `--grace <time>` (extra time kept warm for a late return, default 30m), `--force` (keep warm even past the break-even point), `--no-awake`.

With a time away, first check that you can keep warm: Claude Code needs the CronCreate tool (a deferred tool counts), Codex needs the `sleep` tool. Without it, do not run the script. Say that keeping warm needs Claude Code's scheduled tasks or, in Codex, a GPT-6 series model, and stop.

Run the script for your agent with what the user gave:

- Claude Code: `node scripts/claude-code.mjs [time away] [flags]`
- Codex: `node scripts/codex.mjs [time away] [flags]`

Without a time away the output is an analysis. Show it and stop. With a time away, the output either starts with `Cache Warmer is keeping the cache warm`, and you continue with the section for your agent, or it says why the run did not start: show it and stop.

In Claude Code, when a time away was given and CronCreate is a deferred tool, load CronCreate and CronDelete in the same message that runs the script.

## 2. Keep warm in Claude Code

The output ends with a `Run token:` line, then a schedule: one `cron: … | prompt: …` line for each refresh.

1. Create one scheduled task for each schedule line with CronCreate: `cron` and `prompt` exactly as printed, `recurring: false`. Send all the calls in one message. The times are exact, so leave the minutes as they are. All the tasks belong to the run: keep every one of them.
2. Then show the output above the `Run token:` line, followed by one line saying that the refreshes are scheduled, or which tasks could not be created.

Each task later sends its prompt, `Pause and wait. (Cache Warmer refresh 2 of 5: …)`. That request is the refresh. Answer it with one short line, such as `Paused (refresh 2 of 5).`, and nothing else: call no tools and do not go back to earlier work, because the user is still away.

A message from the user ends the run. When one arrives while tasks of the run are still scheduled, cancel them with CronDelete, in the same message as your first step on what the user asked. Do the same when the user asks to stop keeping warm, and before starting another run.

## 3. Keep warm in Codex

The output ends with a `Run token:` line and a line `Keep-warm plan: call the sleep tool N times (duration_ms=D)`.

1. Show the output above the `Run token:` line.
2. Call the `sleep` tool N times, one call after another, each with `duration_ms` set to D. Do nothing else between the calls: each wake-up is a refresh. A call that returns early while the user has sent no message does not count toward N: call `sleep` again.
3. When the last call returns, reply `Keep-warm finished.` in the user's language, and stop.

A message from the user, or Esc, ends the run: handle the message and do not go back to sleeping.

## 4. Summary

When the user asks how a run went, run `node scripts/summary.mjs <run token>` with the token from that run's output, and show the result.
