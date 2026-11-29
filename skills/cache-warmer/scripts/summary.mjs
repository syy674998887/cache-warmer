#!/usr/bin/env node
// Cache Warmer summary: what a keep-warm run cost and what it saved.
//
//   node summary.mjs <run token>     the token is printed when a run starts
//     --session <id>   the Claude Code session to read (default: this session, from CLAUDE_CODE_SESSION_ID)
//     --thread <id>    the Codex session to read (default: this session, from CODEX_THREAD_ID)
//
// It reads only token counts, timestamps and record types from the session's own log (a Claude Code transcript under
// ~/.claude/projects or a Codex rollout under ~/.codex/sessions): never message text, never credentials. It makes no
// network request, writes no file and starts no other program.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const BP = 10000; // multipliers are basis points of the base input price
const MINUTE = 60_000;
// A refresh hit the cache when at least this share of the context was read from it.
const MIN_HIT_RATIO = 0.9;

/** cw1_<agent>_<start ms>_<TTL min>_<context>_<read bp>_<cold bp>_<output bp>_<USD per 1M input>[_<sleep ms>] */
function parseToken(text) {
  const [version, agent, ...rest] = String(text ?? "").split("_");
  const [since, ttl, context, readBp, coldBp, outputBp, usd, sleepMs] = rest.map(Number);
  // A Codex token ends with one more number than a Claude Code one: the length of a sleep.
  const numeric = rest.length === (agent === "codex" ? 8 : 7) && rest.every((part) => part !== "" && Number.isFinite(Number(part)));
  if (version !== "cw1" || (agent !== "claude" && agent !== "codex") || !numeric) {
    throw new Error("That is not a Cache Warmer run token. Use the one printed when the run started.");
  }
  return { agent, since, ttl, context, readBp, coldBp, outputBp, usd: usd || null, sleepMs };
}

/**
 * The end of a file as lines: a session log can be large, and a run is at its end. What is read has to reach back
 * to the run's start at `since`, or the figures would be for part of the run only.
 */
function tailLines(path, since, maxBytes = 32 * 1024 * 1024) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").split("\n");
    if (buffer.length < size) {
      lines.shift(); // cut off in the middle
      if (!lines.some((line) => Date.parse(parse(line)?.timestamp) <= since)) throw new Error("This session's log has grown too long since that run started for it to be summarized.");
    }
    return lines;
  } finally {
    closeSync(fd);
  }
}

function parse(line) {
  try {
    const r = JSON.parse(line);
    return r && typeof r.timestamp === "string" ? r : undefined;
  } catch {
    return undefined;
  }
}

function checkId(id, variable, option) {
  if (!id) throw new Error(`Cannot tell which session this is: ${variable} is not set. Pass ${option} <id>.`);
  if (!/^[\w-]+$/.test(id)) throw new Error(`Not a session id: ${id}`);
}

/**
 * A Claude Code run, from the transcript. Each response is put down to the turn it belongs to: the turn that started
 * the run (its requests after the plan scheduled the refreshes), a refresh, or anything else. Turns are told apart by
 * record metadata: a scheduled task's prompt carries the task's id, and a prompt from the user has a human origin.
 */
function claudeRun(run, sessionId) {
  checkId(sessionId, "CLAUDE_CODE_SESSION_ID", "--session");
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const file = `${sessionId}.jsonl`;
  const project = existsSync(projects) ? readdirSync(projects).find((name) => existsSync(join(projects, name, file))) : undefined;
  if (!project) throw new Error(`No transcript found for session ${sessionId}.`);

  const t = { refreshes: 0, misses: 0, spent: 0, starts: [], back: undefined, returnHit: undefined };
  let turn = "setup";
  let firstOfRefresh = false;
  let trigger;
  let before = run.context;
  const counted = new Map();
  for (const line of tailLines(join(projects, project, file), run.since)) {
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    const r = parse(line);
    if (!r || r.isSidechain === true) continue;
    const at = Date.parse(r.timestamp);
    if (!(at > run.since)) {
      // A response that began before the run is not part of it, even when its last records come after the start.
      if (r.type === "assistant" && r.message?.id) counted.set(r.message.id, null);
      continue;
    }

    if (r.type === "user") {
      // The newest prompt or tool result before a response is what started that request.
      trigger = at;
      if (r.toolUseResult !== undefined || r.sourceToolAssistantUUID !== undefined) continue; // a tool result
      if (typeof r.scheduledTaskId === "string") {
        turn = "refresh";
        firstOfRefresh = true;
      } else if (r.origin?.kind === "human") {
        turn = "other";
        t.back ??= at;
      } else if (r.isMeta !== true) {
        turn = "other";
      }
      continue;
    }

    const message = r.type === "assistant" ? r.message : undefined;
    const usage = message?.model && message.model !== "<synthetic>" ? message.usage : undefined;
    if (!usage) continue;
    const read = usage.cache_read_input_tokens ?? 0;
    const written = usage.cache_creation_input_tokens ?? 0;
    const input = usage.input_tokens ?? 0;
    const cost = read * run.readBp + written * run.coldBp + input * BP + (usage.output_tokens ?? 0) * run.outputBp;
    // One response is written as several records with the same id; the last one carries its final usage.
    const id = message.id ?? r.uuid;
    const earlier = counted.get(id);
    if (earlier === null) {
      before = read + written + input;
      continue;
    }
    if (earlier === undefined) {
      t.starts.push(trigger ?? at);
      // Tasks that came due together arrive as one turn, and its first response is the one refresh.
      if (turn === "refresh" && firstOfRefresh && t.back === undefined) {
        t.refreshes += 1;
        if (read / before < MIN_HIT_RATIO) t.misses += 1;
      }
      firstOfRefresh = false;
      // The first request after the user is back shows whether the cache was still there.
      if (t.back !== undefined && t.returnHit === undefined && before > 0) t.returnHit = read / before >= MIN_HIT_RATIO;
    }
    if (turn !== "other" && t.back === undefined) t.spent += cost - (earlier ?? 0);
    counted.set(id, cost);
    before = read + written + input;
  }
  return t;
}

/** The `duration_ms` of a sleep call, whose arguments are recorded as JSON text. */
function sleepLength(args) {
  try {
    return JSON.parse(args).duration_ms;
  } catch {
    return undefined;
  }
}

/** The records a Codex run is worked out from; each is told apart by its type, so message text is never looked at. */
const CODEX_RECORDS = /"type":"(?:token_usage_record|turn_aborted|function_call|function_call_output|UserMessage)"/;

/**
 * A Codex run, from the rollout: the model sleeps through the plan, a sleep ending starts a refresh request, and a
 * message from the user or Esc ends the run.
 */
function codexRun(run, threadId) {
  checkId(threadId, "CODEX_THREAD_ID", "--thread");
  // Rollouts are named rollout-<timestamp>-<thread id>.jsonl under sessions/YYYY/MM/DD/.
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const found = existsSync(root) && readdirSync(root, { recursive: true }).find((path) => basename(path).startsWith("rollout-") && path.endsWith(`-${threadId}.jsonl`));
  if (!found) throw new Error(`No rollout found for thread ${threadId}.`);

  const t = { refreshes: 0, misses: 0, spent: 0, starts: [], back: undefined, returnHit: undefined };
  const sleeping = new Set();
  let before = run.context;
  let returnTurn;
  for (const line of tailLines(join(root, found), run.since)) {
    if (!CODEX_RECORDS.test(line)) continue;
    const r = parse(line);
    const at = r ? Date.parse(r.timestamp) : NaN;
    if (!(at > run.since)) continue;
    const p = r.payload ?? {};
    if (r.type === "response_item" && p.type === "function_call" && p.name === "sleep") {
      // Only the sleeps of this run: a model also sleeps to wait for other work, for other lengths of time.
      if (t.back === undefined && sleepLength(p.arguments) === run.sleepMs) sleeping.add(p.call_id);
    } else if (r.type === "response_item" && p.type === "function_call_output") {
      if (sleeping.delete(p.call_id)) t.starts.push(at);
    } else if (r.type === "event_msg" && (p.type === "turn_aborted" || (p.type === "item_completed" && p.item?.type === "UserMessage"))) {
      if (t.back === undefined) {
        t.back = at;
        // Esc ends the run without a request of its own, so the times say whether the cache was warm then.
        returnTurn = p.type === "item_completed" ? p.turn_id : undefined;
      }
    } else if (r.type === "token_usage_record") {
      const input = p.usage?.input_tokens ?? 0; // counts the cached tokens too
      const cached = p.usage?.cached_input_tokens ?? 0;
      if (t.back !== undefined) {
        // The first request of the turn that brought the user back shows whether the cache was still there: what it
        // read from the cache, against the context before the user's message was added.
        if (t.returnHit === undefined && input > 0 && before > 0 && returnTurn != null && p.turn_id === returnTurn) t.returnHit = cached / before >= MIN_HIT_RATIO;
        continue;
      }
      if (t.starts.length > 0) {
        // Until the first sleep ends, a request belongs to the turn that started the run and is not a refresh.
        t.refreshes += 1;
        if (input > 0 && cached / input < MIN_HIT_RATIO) t.misses += 1;
        t.spent += cached * run.readBp + (input - cached) * run.coldBp + (p.usage?.output_tokens ?? 0) * run.outputBp;
      }
      if (input > 0) before = input;
    }
  }
  return t;
}

const trim = (fixed) => fixed.replace(/\.?0+$/, "");
/** 8550 -> "8,550", 26050 -> "26k", 1240000 -> "1.24M". */
function tokens(scaled) {
  const value = scaled / BP;
  const abs = Math.abs(value);
  if (abs >= 999_995_000) return `${trim((value / 1e9).toFixed(2))}B`;
  if (abs >= 999_500) return `${trim((value / 1e6).toFixed(2))}M`;
  if (abs >= 1e4) return `${Math.round(value / 1e3)}k`;
  return (Math.round(value) || 0).toLocaleString("en-US");
}
function dollars(scaled, usd) {
  if (usd === null) return "";
  const amount = Math.abs(((scaled / BP) * usd) / 1e6);
  return ` ≈ ${scaled < 0 ? "-" : ""}$${amount > 0 && amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;
}
const two = (n) => String(n).padStart(2, "0");
const clock = (ms) => `${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * When the run's cache expires, given the requests after its start: a request made before the cache expired extends
 * it to one TTL after that request; a later one rebuilt the cache instead, so nothing after it counts for this run.
 */
function expiry(run, starts) {
  let end = run.since + run.ttl * MINUTE;
  for (const start of [...starts].sort((a, b) => a - b)) {
    if (start >= end) break;
    end = start + run.ttl * MINUTE;
  }
  return end;
}

function report(run, t, now) {
  const cost = `${tokens(t.spent)} token-equivalents${dollars(t.spent, run.usd)}${run.agent === "claude" ? ", scheduling included" : ""}`;
  const head = `Cache Warmer summary: started ${clock(run.since)}, ${plural(t.refreshes, "refresh", "refreshes")}, cost about ${cost}.`;
  const missed = t.misses ? ` ${plural(t.misses, "refresh", "refreshes")} missed the cache.` : "";
  if (t.back === undefined) {
    const end = expiry(run, t.starts);
    return now < end
      ? `${head} No message from you since the start; the cache stays warm until ${clock(end)}.${missed}`
      : `${head} The cache expired at ${clock(end)} before you returned, so this run saved nothing.${missed}`;
  }
  // By the times: whether the requests since the start kept the cache alive until the return.
  const covered = t.back < expiry(run, t.starts.filter((start) => start < t.back));
  // Warm or not: as the first request after the return found it; before that request, as the times say.
  const warm = t.returnHit ?? covered;
  if (!warm) return `${head} The cache had expired when you returned, so this run saved nothing.${missed}`;
  // Without keeping warm, the cache left at the start of the run would have lasted one TTL. A cache found warm
  // across a gap in those requests was kept by something else, which is no saving of this run.
  const avoided = covered && t.back > run.since + run.ttl * MINUTE ? (run.coldBp - run.readBp) * run.context : 0;
  const saved = avoided - t.spent;
  return saved > 0
    ? `${head} The cache was still warm when you returned: about ${tokens(saved)} token-equivalents${dollars(saved, run.usd)} saved against a cold resume.${missed}`
    : `${head} The cache was still warm when you returned, but this run saved nothing.${missed}`;
}

function main(argv) {
  const o = { session: process.env.CLAUDE_CODE_SESSION_ID, thread: process.env.CODEX_THREAD_ID, now: Date.now() };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--session") o.session = argv[++i];
    else if (a === "--thread") o.thread = argv[++i];
    else if (a === "--now") o.now = Number(argv[++i]); // for tests: the current time in milliseconds
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else words.push(a);
  }
  if (words.length !== 1) throw new Error("Give the run token printed when the run started: node summary.mjs <run token>");
  const run = parseToken(words[0]);
  return report(run, run.agent === "codex" ? codexRun(run, o.thread) : claudeRun(run, o.session), o.now);
}

// Errors go to standard output too: the agent shows this output to the user.
try {
  console.log(main(process.argv.slice(2)));
} catch (error) {
  console.log(`Cache Warmer error: ${error instanceof Error ? error.message : String(error)}`);
}
