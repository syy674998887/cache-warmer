#!/usr/bin/env node
// Cache Warmer for Codex.
//
// Works out whether keeping this session's prompt cache warm while you are away costs less than a cold resume, and
// plans the refreshes: the model sleeps in 25-minute stretches, and the request after each one re-reads the cache.
//
//   node codex.mjs                 analyze this session's cache
//   node codex.mjs 2h              plan keeping warm for two hours away
//     --grace 45m     extra time kept warm in case of a late return (default 30m)
//     --force         plan even past the break-even point
//     --no-awake      do not block macOS idle sleep
//     --thread <id>   the session to read (default: this session, from CODEX_THREAD_ID)
//
// It reads only token counts, timestamps, the model name and record types from the session's own rollout under
// ~/.codex/sessions: never message text, never credentials. It makes no network request and writes no file. On macOS
// it starts the system's `caffeinate` for the planned time, so that idle sleep does not interrupt the run.
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

// From OpenAI's price page. Per model: [USD per 1M input tokens, cache-read multiplier, flags]. Multipliers are basis
// points of the input price (10000 = 1x). Unless flagged, a model bills cache writes at 1.25x and output at 5x, and
// keeps a cache entry for at least 30 minutes after its last use. Flags: w = no cache-write price, o = output at 6x,
// t = no documented minimum cache lifetime.
const PRICES_AS_OF = "2026-11-28";
const MODELS = {
  "gpt-6.2-astra": [8, 500], "gpt-6.2-sol": [2, 500], "gpt-6.1-sol": [2, 500], "gpt-6.1-terra": [1, 500],
  "gpt-6-astra": [10, 1000], "gpt-6-sol": [2, 1000], "gpt-6-luna": [0.1, 1000], "gpt-6-cyber": [20, 1000],
  "gpt-6-rosalind": [10, 1000], "gpt-6.2-astra-law": [8, 500], "gpt-6-astra-law": [10, 1000, "w"],
  "gpt-6.2-astra-healthcare": [8, 500], "gpt-6.2-sol-healthcare": [2, 500], "gpt-6-astra-healthcare": [10, 1000, "w"],
  "gpt-6.1-sol-healthcare": [2, 500, "w"], "gpt-5.6-sol": [4, 1000], "gpt-5.6-terra": [2, 1000, "o"],
  "gpt-5.6-luna": [0.2, 1000, "o"], "gpt-5.5": [5, 1000, "wot"], "gpt-5.4": [2.5, 1000, "wot"],
};
const BP = 10000;
const MINUTE = 60_000;
// The cache lifetime assumed for every model, and how long the model sleeps between refreshes: a refresh comes five
// minutes before the cache would expire.
const TTL = 30;
const INTERVAL = 25;
// What one refresh adds beyond reading the context: about 250 tokens left uncached and about 20 output tokens.
const UNCACHED_TOKENS = 250;
const OUTPUT_TOKENS = 20;

/** The end of a file as lines: a rollout can be large, and only its end matters here. */
function tailLines(path, maxBytes = 32 * 1024 * 1024) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").split("\n");
    if (buffer.length < size) lines.shift(); // cut off in the middle
    return lines;
  } finally {
    closeSync(fd);
  }
}

function price(model) {
  const id = model.replace(/-\d{8}$/, ""); // without a dated snapshot suffix
  if (Object.hasOwn(MODELS, id)) {
    const [usd, readBp, flags = ""] = MODELS[id];
    return { id, known: true, usd, readBp, outputBp: flags.includes("o") ? 60000 : 50000, billsWrites: !flags.includes("w"), documented: !flags.includes("t") };
  }
  // Not in the table: the usual rates. On the OpenAI API, GPT-5.6 and later bill cache writes; earlier models do not.
  const version = /^gpt-(\d+)(?:\.(\d+))?/.exec(id);
  const billsWrites = !version || Number(version[1]) > 5 || (Number(version[1]) === 5 && Number(version[2] ?? 0) >= 6);
  return { id, known: false, usd: null, readBp: 1000, outputBp: 50000, billsWrites, documented: false };
}

/** What the economics need to know about the session. */
function readSession(threadId) {
  if (!threadId) throw new Error("Cannot tell which session this is: CODEX_THREAD_ID is not set. Run this from a Codex session, or pass --thread <id>.");
  if (!/^[\w-]+$/.test(threadId)) throw new Error(`Not a thread id: ${threadId}`);
  // Rollouts are named rollout-<timestamp>-<thread id>.jsonl under sessions/YYYY/MM/DD/.
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const found = existsSync(root) && readdirSync(root, { recursive: true }).find((path) => basename(path).startsWith("rollout-") && path.endsWith(`-${threadId}.jsonl`));
  if (!found) throw new Error(`No rollout found for thread ${threadId}.`);

  // Read backwards: the last request's input size, what started that request, the model and the ChatGPT plan.
  let model, plan, input, answered, started;
  let compacted = false;
  const lines = tailLines(join(root, found));
  for (let i = lines.length - 1; i >= 0 && !(input !== undefined && started && model && plan); i--) {
    let r;
    try {
      r = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!r || typeof r.timestamp !== "string") continue;
    const p = r.payload ?? {};
    if (r.type === "compacted" && input === undefined) compacted = true;
    if (r.type === "turn_context" && typeof p.model === "string") model ??= p.model;
    if (r.type === "event_msg" && p.type === "token_count") {
      plan ??= p.rate_limits?.plan_type;
      if (input === undefined && p.info?.last_token_usage) {
        input = p.info.last_token_usage.input_tokens ?? 0;
        answered = Date.parse(r.timestamp);
      }
    }
    // User messages and tool outputs are what start the next request.
    const starts = r.type === "response_item" && (p.type === "message" ? p.role === "user" : String(p.type).endsWith("_output"));
    if (starts && input !== undefined) started ??= Date.parse(r.timestamp);
  }
  if (input === undefined) throw new Error("This session has not completed a request yet, so there is no usage to read. Send a message first.");

  const m = price(model ?? "unknown");
  const notes = [m.documented
    ? `Per the OpenAI API docs, ${m.id} keeps its cache for at least ${TTL} minutes after the last use; the same rule is assumed for a ChatGPT sign-in.`
    : `OpenAI documents no minimum cache lifetime for ${m.id}; assuming ${TTL} minutes.`];
  if (compacted) notes.push("The conversation was compacted after the last request, so the cached prefix is no longer valid.");
  if (!m.known) notes.push(`${m.id} is not in the price table; using the usual rates, with no dollar amounts.`);
  notes.push(plan
    ? "Priced by Codex credit rules (no separate cache-write charge). Dollar amounts are at API prices, not what you are charged."
    : "Priced at OpenAI API rates.");
  notes.push(`Token-equivalents are tokens at the model's base input price. Prices as of ${PRICES_AS_OF}.`);
  return {
    model: m.id, usd: m.usd, readBp: m.readBp, outputBp: m.outputBp, notes, context: input, lastStart: started ?? answered,
    ttlLabel: `${TTL} min${m.documented ? "" : " (estimated)"}`,
    // What a cold resume pays to process the context again: the cache-write rate on the API, plain input on a plan.
    coldBp: !plan && m.billsWrites ? 12500 : BP,
  };
}

/** Costs in tokens x basis points, which keeps the break-even count exact integer math. */
function economics(s) {
  const read = s.context * s.readBp;
  const refresh = read + UNCACHED_TOKENS * s.coldBp + OUTPUT_TOKENS * s.outputBp;
  const cold = s.context * s.coldBp;
  // Keeping warm costs the refreshes and one read on return; the most refreshes that stay within `cold`.
  return { read, refresh, cold, breakEven: Math.floor((cold - read) / refresh) };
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
function minutes(value) {
  if (value < 10 && !Number.isInteger(value)) {
    const seconds = Math.round(value * 60);
    const m = Math.floor(seconds / 60);
    return m === 0 ? `${seconds} s` : seconds % 60 === 0 ? `${m} min` : `${m} min ${seconds % 60} s`;
  }
  const whole = Math.round(value);
  const h = Math.floor(whole / 60);
  return h === 0 ? `${whole} min` : whole % 60 === 0 ? `${h} h` : `${h} h ${whole % 60} min`;
}
const two = (n) => String(n).padStart(2, "0");
const clock = (ms) => `${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const multiplier = (bp) => `${trim((bp / BP).toFixed(3))}×`;
const kilo = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);

/** `2h`, `90m`, `1h30m` or `1d`, in whole minutes. */
function duration(text) {
  const input = text.trim().toLowerCase();
  let total = 0;
  let consumed = 0;
  for (const match of input.matchAll(/(\d+(?:\.\d+)?)\s*([dhm])/g)) {
    if (match.index !== consumed) break;
    total += Number(match[1]) * { d: 1440, h: 60, m: 1 }[match[2]];
    consumed = match.index + match[0].length;
  }
  if (consumed === 0 || consumed !== input.length || Math.round(total) <= 0) throw new Error(`Cannot read the duration "${text}"; write it like 2h, 90m or 1h30m.`);
  return Math.round(total);
}

function analysis(s, e, now) {
  const context = kilo(s.context);
  const expires = s.lastStart + TTL * MINUTE;
  const left = (expires - now) / MINUTE;
  return [
    `Cache Warmer · ${s.model} · TTL ${s.ttlLabel} · context ${context}`,
    `Last request ${clock(s.lastStart)} · ${left > 0 ? `cache expires ${clock(expires)} (${minutes(left)} left)` : `cache expired ${clock(expires)} (${minutes(-left)} ago)`}`,
    "",
    `Each refresh  ${multiplier(s.readBp)} × ${context} + about ${tokens(e.refresh - e.read)} turn overhead = ${tokens(e.refresh)} token-equivalents${dollars(e.refresh, s.usd)}`,
    `Cold resume   ${multiplier(s.coldBp)} × ${context} = ${tokens(e.cold)} token-equivalents${dollars(e.cold, s.usd)}`,
    `Break-even    up to ${plural(e.breakEven, "refresh", "refreshes")}, one every ${minutes(INTERVAL)}: worth it while time away plus grace stays within ${minutes(e.breakEven * INTERVAL + TTL)} from now`,
    "",
    "To keep warm, give the time away, for example 2h or 90m.",
    "",
    ...s.notes.map((note) => `Note: ${note}`),
  ].join("\n");
}

function plan(s, e, o, now) {
  const total = o.away + o.grace;
  const away = `${minutes(o.away)} away (plus ${minutes(o.grace)} grace)`;
  // The fewest refreshes whose last one keeps the cache warm for `total` minutes.
  const refreshes = total <= TTL ? 0 : Math.ceil((total - TTL) / INTERVAL);
  if (refreshes === 0) return `Cache Warmer did not start: ${away} is within the current cache TTL (${s.ttlLabel}), so no refresh is needed.`;
  const keep = refreshes * e.refresh + e.read;
  if (refreshes > e.breakEven && !o.force) {
    return [
      `Cache Warmer did not start: ${away} needs ${plural(refreshes, "refresh", "refreshes")}, past the break-even point (${e.breakEven}).`,
      `Keeping warm would cost about ${Math.round(((keep - e.cold) / e.cold) * 100)}% more than a cold resume. To keep warm anyway, add --force.`,
    ].join("\n");
  }

  const sleepMs = INTERVAL * MINUTE;
  const awakeUntil = now + refreshes * sleepMs + 2 * MINUTE;
  const awake = o.awake && process.platform === "darwin";
  // A timed assertion that outlives this short-lived command and ends by itself. Where a sandbox forbids starting
  // it, the plan still stands.
  if (awake) spawn("/usr/bin/caffeinate", ["-i", "-t", String(Math.ceil((awakeUntil - now) / 1000))], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  // The run token carries what the summary script needs, so that nothing has to be stored anywhere.
  const token = ["cw1", "codex", now, TTL, s.context, s.readBp, s.coldBp, s.outputBp, s.usd ?? 0, sleepMs].join("_");
  return [
    "Cache Warmer is keeping the cache warm",
    `${away}, until ${clock(now + total * MINUTE)}; ${plural(refreshes, "refresh", "refreshes")} expected, one every ${minutes(INTERVAL)}, about ${tokens(e.refresh)} token-equivalents each${dollars(e.refresh, s.usd)}`,
    keep <= e.cold
      ? `Keeping warm costs ${tokens(keep)} token-equivalents against ${tokens(e.cold)} for a cold resume: about ${Math.round(((e.cold - keep) / e.cold) * 100)}% saved`
      : `Started with --force: keeping warm costs ${tokens(keep)} token-equivalents, more than the ${tokens(e.cold)} of a cold resume`,
    "The session shows as working for the whole run. A message from you, or Esc, ends the run at once.",
    awake
      ? `Idle sleep is blocked until ${clock(awakeUntil)}. Closing the lid still puts the computer to sleep and breaks the run.`
      : `The computer has to stay awake until ${clock(awakeUntil)}: sleep breaks the run.`,
    `Run token: ${token}`,
    `Keep-warm plan: call the sleep tool ${plural(refreshes, "time")} (duration_ms=${sleepMs})`,
  ].join("\n");
}

function main(argv) {
  const o = { grace: 30, force: false, awake: true, thread: process.env.CODEX_THREAD_ID, now: Date.now() };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") o.force = true;
    else if (a === "--no-awake") o.awake = false;
    else if (a === "--grace") o.grace = duration(argv[++i] ?? "");
    else if (a === "--thread") o.thread = argv[++i];
    else if (a === "--now") o.now = Number(argv[++i]); // for tests: the current time in milliseconds
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else words.push(a);
  }
  const s = readSession(o.thread);
  const e = economics(s);
  return words.length === 0 ? analysis(s, e, o.now) : plan(s, e, { ...o, away: duration(words.join("")) }, o.now);
}

// Errors go to standard output too: the agent shows this output to the user.
try {
  console.log(main(process.argv.slice(2)));
} catch (error) {
  console.log(`Cache Warmer error: ${error instanceof Error ? error.message : String(error)}`);
}
