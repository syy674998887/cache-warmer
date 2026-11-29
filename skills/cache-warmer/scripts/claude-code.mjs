#!/usr/bin/env node
// Cache Warmer for Claude Code.
//
// Works out whether keeping this session's prompt cache warm while you are away costs less than a cold resume, and
// plans the refreshes: one-shot scheduled tasks, each sending a short prompt whose request re-reads the cache.
//
//   node claude-code.mjs               analyze this session's cache
//   node claude-code.mjs 2h            plan keeping warm for two hours away
//     --grace 45m     extra time kept warm in case of a late return (default 30m)
//     --force         plan even past the break-even point
//     --no-awake      do not block macOS idle sleep
//     --session <id>  the session to read (default: this session, from CLAUDE_CODE_SESSION_ID)
//
// It reads only token counts, timestamps, record types and the beta names of requests from the session's own
// transcript under ~/.claude/projects: never message text, never credentials. It makes no network request and writes
// no file. On macOS it starts the system's `caffeinate` for the planned time, so that idle sleep does not interrupt
// the run.
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// From Anthropic's price page. Per model: [USD per 1M input tokens, cache-read multiplier]. Multipliers are basis
// points of the input price (10000 = 1x). Every model bills a 5-minute cache write at 1.25x, a 1-hour write at 2x and
// output at 5x. USD 0: the model is priced in two tiers by prompt length, so it is shown without dollar amounts.
const PRICES_AS_OF = "2026-11-28";
const MODELS = {
  "claude-fable-5-2": [8, 250], "claude-mythos-5-2": [8, 250], "claude-fable-5-1": [10, 250],
  "claude-mythos-5-1": [10, 250], "claude-fable-5": [10, 1000], "claude-mythos-5": [10, 1000],
  "claude-opus-5-5": [4, 500], "claude-opus-5": [5, 1000], "claude-opus-4-8": [5, 1000], "claude-opus-4-7": [5, 1000],
  "claude-opus-4-6": [5, 1000], "claude-opus-4-5": [5, 1000], "claude-opus-4-1": [15, 1000],
  "claude-sonnet-5-5": [2, 500], "claude-sonnet-5": [2, 1000], "claude-sonnet-4-6": [3, 1000],
  "claude-sonnet-4-5": [3, 1000], "claude-haiku-5-5": [0, 1000], "claude-haiku-4-5": [1, 1000],
};
const BP = 10000;
const OUTPUT_BP = 50000;
const MINUTE = 60_000;
// Per cache lifetime: its minutes, what a cold resume pays to write the context again, and the minutes between
// refreshes. Scheduled tasks start on whole minutes, so a refresh comes up to a minute after its planned time: on the
// 1-hour tier at most 50 minutes after the last request, before Claude Code may compact a conversation left idle for
// about 54; on the 5-minute tier at most 4.
const TIERS = { "1h": { ttl: 60, coldBp: 20000, interval: 49 }, "5m": { ttl: 5, coldBp: 12500, interval: 3 } };
// Claude Code's own cache keep-alive, where Anthropic has switched it on for an account: the server records cache
// writes at the 5-minute rate, and Claude Code renews the cache every 30 seconds, without a model turn, for an hour
// after the last activity. That hour is Claude Code's default; the real setting is not in the transcript. A refresh
// is a request like any other and starts the hour again, so the timing is that of the 1-hour tier.
const KEEP_ALIVE = { ttl: 60, coldBp: 12500, interval: 49 };
// What one refresh adds beyond reading the context, as measured on Claude Code 2.1.332: its own turn writes about 60
// tokens of new conversation and outputs about 25; creating its scheduled task writes about 280 and outputs about 140.
const WRITTEN_TOKENS = 340;
const OUTPUT_TOKENS = 165;
// Scheduling takes two requests in the turn that starts a run. Each reads the context; together they also write about
// 2,400 tokens (this script's output, and the scheduling tools' definitions when those load on demand) and output
// about 280.
const SETUP_REQUESTS = 2;
const SETUP_WRITTEN_TOKENS = 2400;
const SETUP_OUTPUT_TOKENS = 280;
// A run also makes the conversation longer, and every later request reads that as well: about 4,300 tokens when it
// starts (this skill's instructions, this script's output, the scheduling tools' definitions) and about 300 for each
// scheduled task.
const RUN_TOKENS = 4300;
const TASK_TOKENS = 300;
// Claude Code allows 50 scheduled tasks in a session; a run leaves two for the user's own.
const MAX_TASKS = 48;

/** The end of a file as lines: a transcript can be large, and only its end matters here. */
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

/** A main-conversation record that is a prompt, a tool result, a request or a response; undefined for any other line. */
function record(line) {
  if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"') && !line.includes('"type":"api-request"')) return undefined;
  try {
    const r = JSON.parse(line);
    return r && r.isSidechain !== true && typeof r.timestamp === "string" ? r : undefined;
  } catch {
    return undefined;
  }
}

/** What the economics need to know about the session. */
function readSession(sessionId) {
  if (!sessionId) throw new Error("Cannot tell which session this is: CLAUDE_CODE_SESSION_ID is not set. Run this from a Claude Code session, or pass --session <id>.");
  if (!/^[\w-]+$/.test(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const file = `${sessionId}.jsonl`;
  const project = existsSync(projects) ? readdirSync(projects).find((name) => existsSync(join(projects, name, file))) : undefined;
  if (!project) throw new Error(`No transcript found for session ${sessionId}.`);

  // Read backwards: the last response, the cache lifetime of the last cache write, and what started the last request.
  let last, answered, tier, started, asksKeepAlive;
  const lines = tailLines(join(projects, project, file));
  for (let i = lines.length - 1; i >= 0 && !(last && tier && started); i--) {
    const r = record(lines[i]);
    if (!r) continue;
    if (r.type === "api-request") {
      // A request is recorded between what started it and its response, so the newest one is met first. Subagents
      // and other side requests are recorded under other sources.
      if (asksKeepAlive === undefined && typeof r.querySource === "string" && r.querySource.startsWith("repl_main_thread")) {
        asksKeepAlive = Array.isArray(r.params?.betas) && r.params.betas.some((beta) => typeof beta === "string" && beta.startsWith("cache-keepalive-"));
      }
      continue;
    }
    const message = r.message ?? {};
    if (r.type === "assistant" && message.usage && message.model && message.model !== "<synthetic>") {
      answered ??= Date.parse(r.timestamp);
      last ??= message;
      const written = message.usage.cache_creation ?? {};
      tier ??= written.ephemeral_1h_input_tokens > 0 ? "1h" : written.ephemeral_5m_input_tokens > 0 ? "5m" : undefined;
    } else if (r.type === "user" && last) {
      // The newest prompt or tool result before the last response is what started that request.
      started ??= Date.parse(r.timestamp);
    }
  }
  if (!last) throw new Error("This session has not completed a request yet, so there is no usage to read. Send a message first.");

  const model = last.model.replace(/-\d{8}$/, ""); // without a dated snapshot suffix
  const known = Object.hasOwn(MODELS, model);
  const [usd, readBp] = known ? MODELS[model] : [0, 1000];
  const notes = [];
  // A request that asks for the keep-alive is written at the 5-minute rate; a 1-hour write means it was not applied.
  const keptAlive = asksKeepAlive === true && tier === "5m";
  if (keptAlive) notes.push(`Claude Code's own cache keep-alive is on for this session: cache writes are billed at the 5-minute rate, and the cache lasts about ${KEEP_ALIVE.ttl} minutes after the last activity (Claude Code's default) while Claude Code is running and the computer is awake.`);
  if (!tier) notes.push("No cache write found in the transcript; assuming a 5-minute TTL.");
  if (!known) notes.push(`${model} is not in the price table; using the usual Claude rates, with no dollar amounts.`);
  notes.push("Token-equivalents are tokens at the model's base input price. Dollar amounts are at API prices; on a subscription the saving is quota and waiting time.");
  notes.push(`Prices as of ${PRICES_AS_OF}.`);
  const u = last.usage;
  return {
    model, usd: usd || null, readBp, notes, keptAlive,
    ...(keptAlive ? { tier: "1h (keep-alive)", ...KEEP_ALIVE } : { tier: tier ?? "5m", ...TIERS[tier ?? "5m"] }),
    context: (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.input_tokens ?? 0),
    lastStart: started ?? answered,
  };
}

/** Costs in tokens x basis points, which keeps the break-even count exact integer math. */
function economics(s) {
  const read = s.context * s.readBp;
  const refresh = read + WRITTEN_TOKENS * s.coldBp + OUTPUT_TOKENS * OUTPUT_BP;
  const setup = SETUP_REQUESTS * read + SETUP_WRITTEN_TOKENS * s.coldBp + SETUP_OUTPUT_TOKENS * OUTPUT_BP;
  const cold = s.context * s.coldBp;
  // What a run of n refreshes adds to each later read, and what it costs: the setup, the refreshes and one read on
  // return.
  const grown = (n) => (RUN_TOKENS + n * TASK_TOKENS) * s.readBp;
  const keep = (n) => setup + n * refresh + read + (n + 1) * grown(n);
  // The most refreshes that stay within `cold`.
  let breakEven = 0;
  while (keep(breakEven + 1) <= cold) breakEven++;
  return { read, refresh, setup, cold, grown, keep, breakEven, most: Math.min(breakEven, MAX_TASKS) };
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
  const expires = s.lastStart + s.ttl * MINUTE;
  const left = (expires - now) / MINUTE;
  const lines = [
    `Cache Warmer · ${s.model} · TTL ${s.tier} · context ${context}`,
    `Last request ${clock(s.lastStart)} · ${left > 0 ? `cache expires ${clock(expires)} (${minutes(left)} left)` : `cache expired ${clock(expires)} (${minutes(-left)} ago)`}`,
    "",
    `Each refresh  ${multiplier(s.readBp)} × ${context} + about ${tokens(e.refresh - e.read)} overhead = ${tokens(e.refresh)} token-equivalents${dollars(e.refresh, s.usd)}`,
    `Scheduling    ${SETUP_REQUESTS} requests when a run starts: ${SETUP_REQUESTS} × ${multiplier(s.readBp)} × ${context} + about ${tokens(e.setup - SETUP_REQUESTS * e.read)} overhead = ${tokens(e.setup)} token-equivalents${dollars(e.setup, s.usd)}`,
    `Cold resume   ${multiplier(s.coldBp)} × ${context} = ${tokens(e.cold)} token-equivalents${dollars(e.cold, s.usd)}`,
    `Break-even    up to ${plural(e.most, "refresh", "refreshes")}, one every ${minutes(s.interval)}: worth it while time away plus grace stays within ${minutes(e.most * s.interval + s.ttl)} from now`,
    "",
    "To keep warm, give the time away, for example 2h or 90m.",
    "",
    ...s.notes.map((note) => `Note: ${note}`),
  ];
  if (e.breakEven > MAX_TASKS) lines.push(`Note: The break-even point is ${e.breakEven} refreshes, but Claude Code allows 50 scheduled tasks in a session, so a run plans at most ${MAX_TASKS}.`);
  return lines.join("\n");
}

function plan(s, e, o, now) {
  const total = o.away + o.grace;
  const away = `${minutes(o.away)} away (plus ${minutes(o.grace)} grace)`;
  // The fewest refreshes whose last one keeps the cache warm for `total` minutes.
  const refreshes = total <= s.ttl ? 0 : Math.ceil((total - s.ttl) / s.interval);
  if (refreshes === 0) {
    // Nothing is started, so nothing keeps the computer awake either.
    const caveat = s.keptAlive ? " Claude Code's keep-alive stops when the computer sleeps, and the cache then lasts 5 minutes." : "";
    return `Cache Warmer did not start: ${away} is within the current cache TTL (${s.tier}), so no refresh is needed.${caveat}`;
  }
  const keep = e.keep(refreshes);
  const each = e.refresh + e.grown(refreshes);
  if (refreshes > e.breakEven && !o.force) {
    return [
      `Cache Warmer did not start: ${away} needs ${plural(refreshes, "refresh", "refreshes")}, past the break-even point (${e.breakEven}).`,
      `Keeping warm would cost about ${Math.round(((keep - e.cold) / e.cold) * 100)}% more than a cold resume. To keep warm anyway, add --force.`,
    ].join("\n");
  }
  if (refreshes > MAX_TASKS) {
    return `Cache Warmer did not start: ${away} needs ${refreshes} refreshes, and Claude Code allows 50 scheduled tasks in a session. The longest run is ${minutes(MAX_TASKS * s.interval + s.ttl)}, grace included.`;
  }

  // Scheduled tasks start on whole minutes: a refresh is set for the first whole minute at or after its planned
  // time, and a minute earlier when that would be :00 or :30, where Claude Code shifts one-shot tasks.
  const fires = Array.from({ length: refreshes }, (_, k) => {
    const at = Math.ceil((now + (k + 1) * s.interval * MINUTE) / MINUTE) * MINUTE;
    return new Date(at).getMinutes() % 30 === 0 ? at - MINUTE : at;
  });
  const deadline = now + total * MINUTE;
  const awake = o.awake && process.platform === "darwin";
  // A timed assertion that outlives this short-lived command and ends by itself. Where a sandbox forbids starting
  // it, the plan still stands.
  if (awake) spawn("/usr/bin/caffeinate", ["-i", "-t", String(total * 60)], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  const times = fires.map(clock);
  // The run token carries what the summary script needs, so that nothing has to be stored anywhere.
  const token = ["cw1", "claude", now, s.ttl, s.context, s.readBp, s.coldBp, OUTPUT_BP, s.usd ?? 0].join("_");
  return [
    "Cache Warmer is keeping the cache warm",
    `${away}, until ${clock(deadline)}; ${plural(refreshes, "refresh", "refreshes")} expected, one every ${minutes(s.interval)}, about ${tokens(each)} token-equivalents each${dollars(each, s.usd)}`,
    keep <= e.cold
      ? `Keeping warm costs ${tokens(keep)} token-equivalents against ${tokens(e.cold)} for a cold resume: about ${Math.round(((e.cold - keep) / e.cold) * 100)}% saved`
      : `Started with --force: keeping warm costs ${tokens(keep)} token-equivalents, more than the ${tokens(e.cold)} of a cold resume`,
    `Refresh times: ${times.length > 6 ? `${times.slice(0, 3).join(", ")} … ${times.at(-1)}` : times.join(", ")}. Each refresh shows a short "Pause and wait" prompt in the conversation and a one-line reply.`,
    awake
      ? `Idle sleep is blocked until ${clock(deadline)}. Closing the lid still puts the computer to sleep and breaks the run.`
      : `The computer has to stay awake until ${clock(deadline)}: sleep breaks the run.`,
    "A message from you ends the run: the refreshes still scheduled are cancelled.",
    `Run token: ${token}`,
    "Schedule: for each line below, create a one-shot scheduled task (recurring: false) with that cron expression and prompt, exactly as written.",
    ...fires.map((at, k) => {
      const d = new Date(at);
      return `cron: ${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} * | prompt: Pause and wait. (Cache Warmer refresh ${k + 1} of ${refreshes}: reply with one short line and call no tools.)`;
    }),
  ].join("\n");
}

function main(argv) {
  const o = { grace: 30, force: false, awake: true, session: process.env.CLAUDE_CODE_SESSION_ID, now: Date.now() };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") o.force = true;
    else if (a === "--no-awake") o.awake = false;
    else if (a === "--grace") o.grace = duration(argv[++i] ?? "");
    else if (a === "--session") o.session = argv[++i];
    else if (a === "--now") o.now = Number(argv[++i]); // for tests: the current time in milliseconds
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else words.push(a);
  }
  const s = readSession(o.session);
  const e = economics(s);
  return words.length === 0 ? analysis(s, e, o.now) : plan(s, e, { ...o, away: duration(words.join("")) }, o.now);
}

// Errors go to standard output too: the agent shows this output to the user.
try {
  console.log(main(process.argv.slice(2)));
} catch (error) {
  console.log(`Cache Warmer error: ${error instanceof Error ? error.message : String(error)}`);
}
