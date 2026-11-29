<div align="center">

# Cache Warmer

**Keep your prompt cache warm while you are away, only when it costs less than a cold resume.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)
![Codex plugin](https://img.shields.io/badge/Codex-plugin-10A37F)

English · [简体中文](README.zh-CN.md)

</div>

Cache Warmer is a plugin for Claude Code and Codex. You declare how long you will be away; it compares the cost of the refreshes needed to keep the session's prompt cache alive with the cost of a cold resume, and keeps the cache warm only when that is cheaper.

```text
Cache Warmer · Claude Opus 5.5 (claude-opus-5-5) · TTL 1h · context 150k
Last request 14:08 · cache expires 15:08 (48 min left)

Each refresh  0.05× × 150k + about 1,050 turn overhead = 8,550 token-equivalents ≈ $0.03
Cold resume   2× × 150k = 300k token-equivalents ≈ $1.20
Break-even    up to 34 refreshes, one every 50 min: worth it while time away plus grace stays within 29 h 20 min from now
```

Token-equivalents are tokens priced at the model's base input rate, so cache reads, cache writes and output add up in one unit.

It suits sessions of roughly 100–200k tokens that you will return to, and Codex sessions. Above 200k tokens, Claude Code's idle compaction is usually cheaper.

## Installation

Requires Node.js 22.15 or later (23.8 or later on Node 23). Tested on macOS with Claude Code 2.1.332 and Codex 0.172.0.

### Claude Code

```text
/plugin marketplace add syy674998887/cache-warmer
/plugin install cache-warmer@cache-warmer
```

After installing or updating, start a new session, or `/exit` and run `claude --resume`. The plugin's monitor starts only with a session.

### Codex

```text
codex plugin marketplace add syy674998887/cache-warmer
codex plugin add cache-warmer@cache-warmer
```

Requires a GPT-6 series model, which provides the `sleep` tool. Trust the plugin's Stop hook when Codex prompts at startup, and again after each update. The hook provides the summary on return; nothing else depends on it.

## Usage

| Claude Code | Codex | Action |
|---|---|---|
| `/cache-warmer:start` | `$cache-warmer:start` | Show cache expiry, refresh and cold-resume cost, and the break-even point |
| `/cache-warmer:start 2h` | `$cache-warmer:start 2h` | Keep warm for the stated time if it pays off |
| `/cache-warmer:stop` | Any message, or Esc | Stop early |
| `/cache-warmer:dashboard` | `$cache-warmer:dashboard` | List past runs with cost, outcome and total savings |

Durations are written as `2h`, `90m` or `1h30m`. Options for `start <duration>`:

| Option | Effect |
|---|---|
| `--grace 45m` | Extra time kept warm in case of a late return. Default: 30 minutes. |
| `--force` | Keep warm past the break-even point. By default the plugin refuses and explains why. |
| `--no-awake` | Do not block macOS idle sleep during the run. |

Sending a message on return ends the run and prints a one-line summary of its cost and savings. Output is in English; where a command goes through a model turn, the model relays its output in the language you write in.

## How it works

| | Claude Code | Codex |
|---|---|---|
| Refresh | The plugin's monitor posts a short "Pause and wait" notice; Claude's one-line reply re-reads the cache | The model loops on the `sleep` tool, 25 minutes at a time; each wake-up re-reads the cache |
| Timing | 10 minutes before a 1h cache expires, ahead of idle compaction at about 54 idle minutes; 45 seconds before a 5m cache expires | 5 minutes before the 30-minute retention ends |
| Verification | After every refresh; the run stops if less than 90% came from cache | None per refresh; misses are reported in the summary and dashboard |
| Commands without a model turn | `start` without a duration, `stop`, `dashboard` | None |

A run ends when you send a message. Messages you did not type, such as those from other sessions, do not end it: each starts a turn that reads and renews the cache, so the next refresh moves later and a run may finish without one. Savings count only when a refresh kept the cache warm.

Prices come from a dated snapshot of the official price pages ([`src/pricing.json`](src/pricing.json)), updated from this repository at most once a day. Models missing from the table use family default rates, and the output says so.

### Claude Code's built-in keep-alive

Anthropic enables this per account; it is not a user setting. When it is on, Claude Code bills cache writes at the 5-minute rate (1.25× input instead of 2×) and renews the cache itself for up to 60 minutes after your last activity. `tengu_sequential_cloud` in `~/.claude.json` shows whether your account has it; `"promptCacheTtl": "1h"` in your settings turns it off.

The plugin detects it from the request metadata in the transcript, then:

- treats the cache as lasting 60 minutes and refreshes every 50, as on the 1h tier;
- prices a cold resume at the 5-minute write rate;
- blocks idle sleep until your time away plus grace ends, because the keep-alive stops when the computer sleeps or Claude Code exits, leaving the cache 5 minutes.

They work together: the keep-alive makes cold resumes cheaper, and the plugin covers absences beyond its 60 minutes. A 150k context on Claude Opus 5.5, away for 2 hours, at API prices:

| | Cold resume, no plugin | Kept warm by the plugin |
|---|---|---|
| 1h tier | ~300k token-equivalents | ~25k |
| Built-in keep-alive | ~188k | ~24k |

Detection follows Claude Code's code and user reports; it has not been tested on an account with the keep-alive on.

## Standalone skill

This branch also carries Cache Warmer as one agent skill, [`skills/cache-warmer`](skills/cache-warmer): a `SKILL.md` and three self-contained scripts, with no plugin, hook or monitor. It is for setups where you would rather not install a plugin. With the plugin installed you do not need it, and in Codex the two should not share a session: the plugin's hook would summarize the skill's run as well.

Copy the folder to where your agent reads skills:

| Agent | Folder |
|---|---|
| Claude Code | `~/.claude/skills/cache-warmer`, or `.claude/skills/cache-warmer` in a project |
| Codex | `~/.agents/skills/cache-warmer`, or `.agents/skills/cache-warmer` in a repository |

It needs Node.js 22 or later. Claude Code has to be an interactive session with scheduled tasks (the CronCreate tool); Codex needs a GPT-6 series model.

| Claude Code | Codex | Action |
|---|---|---|
| `/cache-warmer` | `$cache-warmer` | Show cache expiry, refresh and cold-resume cost, and the break-even point |
| `/cache-warmer 2h` | `$cache-warmer 2h` | Keep warm for the stated time if it pays off |
| Any message | Any message, or Esc | Stop early |
| Ask how the run went | Ask how the run went | Summarize the run's cost and savings |

`--grace`, `--force` and `--no-awake` work as above. In Claude Code you can also ask in your own words, such as "keep this session warm for two hours".

It differs from the plugin in three ways:

- In Claude Code every refresh is scheduled when the run starts, as a one-shot task, 48 at most. Scheduling takes two requests of its own, which the estimate counts.
- Refreshes are not verified one by one, and the summary comes when you ask for it, not on your return.
- There is no dashboard, and the prices are a table inside the scripts, updated with this branch.

## Limitations

- Nothing runs while the computer sleeps. The plugin blocks idle sleep, not lid-close sleep.
- Claude Code monitors are experimental and run only in the interactive CLI. `/clear` and `/resume` do not restart the monitor: to keep warm in another session, `/exit` and run `claude --resume`. A run in progress ends when you switch sessions.
- With `disableAllHooks`, the monitor does not start: Claude Code cannot keep warm, and the other commands cost a model turn.
- Each Claude Code refresh leaves a short exchange in the conversation. Codex shows the session as working for the whole run.
- In Claude Code, hook-answered commands appear under `UserPromptExpansion operation blocked by hook:`. Claude Code adds this header; it is not an error.
- Savings are quoted at API prices. On a subscription the saving is quota and waiting time.
- The plugin reads the clients' internal transcript and rollout formats, which can change between versions.
- Codex does not guarantee cache retention: after a 25-minute sleep, a wake-up occasionally hits only part of the cache.

## Privacy

- Reads only token counts, timestamps and record metadata from transcripts and rollouts; never message text or credential files.
- All model requests are made by the official client. The plugin does not call a model API.
- The only network request downloads the price table from this repository.
- Run records stay on the local machine.

## Development

```text
npm install
npm test          # build, then run the tests
npm run package   # copy the runtime into plugins/*/dist; commit it with src/ changes
```

To try the Claude Code plugin locally: `claude --plugin-dir plugins/claude`.

## License

[MIT](LICENSE)
