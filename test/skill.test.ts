import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { analysis } from "../src/analysis.js";
import { readKeepWarmRuns, settleCodexRun } from "../src/codex-runs.js";
import { formatMultiplier, formatTokens, formatUsd } from "../src/format.js";
import { runSummary, startKeeper } from "../src/keeper.js";
import { BUNDLED_PRICING } from "../src/pricing.js";
import { claudeSnapshot, codexSnapshot } from "../src/session.js";

// The standalone skill is three self-contained scripts that repeat the plugin's arithmetic. These tests run them the
// way an agent does, against synthetic logs, and hold their numbers to the plugin's.

// The scripts print clock times in local time; so does the plugin code they are compared with.
process.env.TZ = "UTC";

const skill = join(import.meta.dirname, "..", "..", "skills", "cache-warmer");
const root = mkdtempSync(join(tmpdir(), "cache-warmer-skill-"));
after(() => rmSync(root, { recursive: true, force: true }));

const pricing = { table: BUNDLED_PRICING, source: "bundled" as const };
const T0 = Date.parse("2026-11-04T10:00:00.000Z");
const stamp = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const ms = (minute: number) => String(T0 + minute * 60_000);

function run(script: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, [join(skill, "scripts", script), ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", TZ: "UTC", ...env },
  }).trimEnd();
}

const lineOf = (text: string, start: string) => text.split("\n").find((line) => line.startsWith(start));

// What claude-code.mjs adds to a refresh beyond the read, and what it counts for scheduling.
const WRITTEN_TOKENS = 340;
const OUTPUT_TOKENS = 165;
const SETUP_REQUESTS = 2;
const SETUP_WRITTEN_TOKENS = 2400;
const SETUP_OUTPUT_TOKENS = 280;

type Tier = "1h" | "5m";
let counter = 0;

/** A Claude Code transcript with the fields the scripts read, and placeholder text they must never need. */
function transcript(model: string, tier: Tier | undefined, context = 150_000) {
  counter += 1;
  const sessionId = `aaaaaaaa-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  const home = join(root, `claude-${counter}`);
  const records: object[] = [];
  const message = { role: "user", content: "text the scripts never read" };
  let replies = 0;
  const t = {
    sessionId,
    env: { CLAUDE_CONFIG_DIR: home },
    args: ["--session", sessionId],
    typed(minute: number) {
      records.push({ type: "user", timestamp: stamp(minute), origin: { kind: "human" }, promptSource: "typed", message });
      return t;
    },
    slashCommand(minute: number) {
      records.push({ type: "user", timestamp: stamp(minute), origin: { kind: "human" }, message });
      return t;
    },
    notification(minute: number) {
      records.push({ type: "user", timestamp: stamp(minute), origin: { kind: "task-notification" }, message });
      return t;
    },
    toolResult(minute: number) {
      records.push({ type: "user", timestamp: stamp(minute), toolUseResult: { ok: true }, sourceToolAssistantUUID: "uuid", message });
      return t;
    },
    /** A request as Claude Code records it, without its content: where it came from and the betas it named. */
    request(minute: number, betas: string[], querySource = "repl_main_thread") {
      records.push({ type: "api-request", timestamp: stamp(minute), querySource, params: { model, betas } });
      return t;
    },
    fire(minute: number, taskId: string) {
      records.push({ type: "user", timestamp: stamp(minute), isMeta: true, promptSource: "system", scheduledTaskId: taskId, message });
      return t;
    },
    /** One response; `count` > 1 writes it as several records with the same id, as Claude Code does, a second apart. */
    reply(minute: number, read: number, written: number, output = 40, count = 1) {
      replies += 1;
      const usage = {
        input_tokens: 3,
        output_tokens: output,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: written,
        ...(tier ? { cache_creation: { [`ephemeral_${tier}_input_tokens`]: written } } : {}),
      };
      for (let i = 0; i < count; i++) {
        records.push({ type: "assistant", timestamp: stamp(minute + i / 60), message: { id: `msg_${replies}`, model, usage } });
      }
      return t;
    },
    write() {
      const dir = join(home, "projects", "-work-project");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sessionId}.jsonl`), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
      return t;
    },
  };
  // The session so far: one request, ten minutes ago, that left `context` tokens in the cache.
  return t.typed(-10).reply(-10, context - 1003, 1000);
}

const SLEEP_MS = 1_500_000;

/** A Codex rollout with the records the scripts read. */
function rollout(model: string, plan: string | null, input = 150_000) {
  counter += 1;
  const threadId = `01a1a83f-0000-7000-8000-${String(counter).padStart(12, "0")}`;
  const home = join(root, `codex-${counter}`);
  const records: object[] = [
    { type: "session_meta", timestamp: stamp(-11), payload: { id: threadId, cwd: "/work/project", source: "cli" } },
    { type: "response_item", timestamp: stamp(-11), payload: { type: "additional_tools", tools: [{ name: "sleep", parameters: { properties: { duration_ms: { type: "integer" } } } }] } },
    { type: "turn_context", timestamp: stamp(-11), payload: { model, cwd: "/work/project" } },
    { type: "response_item", timestamp: stamp(-10), payload: { type: "message", role: "user" } },
    { type: "event_msg", timestamp: stamp(-10), payload: { type: "token_count", info: { last_token_usage: { input_tokens: input } }, rate_limits: plan ? { plan_type: plan } : {} } },
  ];
  const event = (minute: number, payload: object) => records.push({ type: "event_msg", timestamp: stamp(minute), payload });
  const r = {
    threadId,
    env: { CODEX_HOME: home },
    args: ["--thread", threadId],
    path: join(home, "sessions", "2026", "11", "04", `rollout-2026-11-04T10-00-00-${threadId}.jsonl`),
    turn(minute: number, id: string) {
      event(minute, { type: "task_started", turn_id: id });
      return r;
    },
    user(minute: number, id: string) {
      event(minute, { type: "item_completed", turn_id: id, item: { type: "UserMessage" } });
      return r;
    },
    aborted(minute: number, id: string) {
      event(minute, { type: "turn_aborted", turn_id: id, reason: "interrupted" });
      return r;
    },
    sleep(minute: number, callId: string, durationMs = SLEEP_MS) {
      records.push({ type: "response_item", timestamp: stamp(minute), payload: { type: "function_call", name: "sleep", call_id: callId, arguments: JSON.stringify({ duration_ms: durationMs }) } });
      return r;
    },
    woke(minute: number, callId: string) {
      records.push({ type: "response_item", timestamp: stamp(minute), payload: { type: "function_call_output", call_id: callId } });
      return r;
    },
    compacted(minute: number) {
      records.push({ type: "compacted", timestamp: stamp(minute), payload: {} });
      return r;
    },
    usage(minute: number, turnId: string, inputTokens: number, cached: number) {
      records.push({ type: "token_usage_record", timestamp: stamp(minute), payload: { turn_id: turnId, usage: { input_tokens: inputTokens, cached_input_tokens: cached, output_tokens: 20 } } });
      return r;
    },
    write() {
      mkdirSync(join(r.path, ".."), { recursive: true });
      writeFileSync(r.path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
      return r;
    },
  };
  return r;
}

test("Claude Code script: every Claude model in the price table is priced as the plugin prices it", () => {
  const models = BUNDLED_PRICING.models.filter((model) => model.provider === "anthropic");
  assert.ok(models.length > 0);
  for (const model of models) {
    for (const tier of ["1h", "5m"] as const) {
      const t = transcript(model.id, tier).write();
      process.env.CLAUDE_CONFIG_DIR = t.env.CLAUDE_CONFIG_DIR;
      const s = claudeSnapshot(t.sessionId, pricing);
      const plugin = analysis(s, undefined, new Date(T0));
      const output = run("claude-code.mjs", [...t.args, "--now", ms(0)], t.env);

      assert.equal(lineOf(output, "Cache Warmer"), `Cache Warmer · ${model.id} · TTL ${tier} · context 150k`);
      assert.equal(lineOf(output, "Last request"), lineOf(plugin, "Last request"));
      assert.equal(lineOf(output, "Cold resume"), lineOf(plugin, "Cold resume"), `${model.id} ${tier}`);
      // A refresh costs a little more than the plugin's: the model also creates the scheduled task that sends it.
      const overhead = (WRITTEN_TOKENS * s.coldBp + OUTPUT_TOKENS * 50_000) / 10_000;
      const refresh = (150_000 * s.price.readBp) / 10_000 + overhead;
      assert.equal(
        lineOf(output, "Each refresh"),
        `Each refresh  ${formatMultiplier(s.price.readBp)} × 150k + about ${formatTokens(overhead)} overhead = ${formatTokens(refresh)} token-equivalents${formatUsd(refresh, s.price.inputUsdPerMTok)}`,
        `${model.id} ${tier}`,
      );
      const setupOverhead = (SETUP_WRITTEN_TOKENS * s.coldBp + SETUP_OUTPUT_TOKENS * 50_000) / 10_000;
      const setup = (SETUP_REQUESTS * 150_000 * s.price.readBp) / 10_000 + setupOverhead;
      assert.equal(
        lineOf(output, "Scheduling"),
        `Scheduling    2 requests when a run starts: 2 × ${formatMultiplier(s.price.readBp)} × 150k + about ${formatTokens(setupOverhead)} overhead = ${formatTokens(setup)} token-equivalents${formatUsd(setup, s.price.inputUsdPerMTok)}`,
      );
    }
  }
});

test("Codex script: every OpenAI model in the price table gives the plugin's analysis, on a plan and on the API", () => {
  const models = BUNDLED_PRICING.models.filter((model) => model.provider === "openai");
  assert.ok(models.length > 0);
  for (const model of models) {
    for (const plan of ["pro", null]) {
      const r = rollout(model.id, plan).write();
      process.env.CODEX_HOME = r.env.CODEX_HOME;
      const plugin = analysis(codexSnapshot(r.threadId, pricing), undefined, new Date(T0));
      const output = run("codex.mjs", [...r.args, "--now", ms(0)], r.env);
      for (const start of ["Last request", "Each refresh", "Cold resume", "Break-even", "Note: Per the OpenAI", "Note: OpenAI documents", "Note: Priced"]) {
        assert.equal(lineOf(output, start), lineOf(plugin, start), `${model.id} ${plan ?? "api"}: ${start}`);
      }
      assert.match(output, new RegExp(`^Cache Warmer · ${model.id.replaceAll(".", "\\.")} · TTL 30 min`));
    }
  }
});

test("the scripts' price tables carry the date of the plugin's", () => {
  for (const script of ["claude-code.mjs", "codex.mjs"]) {
    assert.match(readFileSync(join(skill, "scripts", script), "utf8"), new RegExp(`PRICES_AS_OF = "${BUNDLED_PRICING.asOf}"`), script);
  }
});

test("Claude Code script: models outside the table and transcripts without a cache write", () => {
  const unknown = transcript("claude-opus-9-20270101", "1h").write();
  const output = run("claude-code.mjs", [...unknown.args, "--now", ms(0)], unknown.env);
  assert.equal(lineOf(output, "Each refresh"), "Each refresh  0.1× × 150k + about 1,505 overhead = 17k token-equivalents");
  assert.match(output, /Note: claude-opus-9 is not in the price table; using the usual Claude rates, with no dollar amounts\./);

  const noWrite = transcript("claude-opus-5-5", undefined).write();
  const assumed = run("claude-code.mjs", [...noWrite.args, "--now", ms(0)], noWrite.env);
  assert.match(assumed, /· TTL 5m ·/);
  assert.match(assumed, /Note: No cache write found in the transcript; assuming a 5-minute TTL\./);
  assert.equal(lineOf(assumed, "Last request"), "Last request 09:50 · cache expired 09:55 (5 min ago)");
});

test("Claude Code script: Claude Code's own keep-alive makes 5-minute writes last an hour", () => {
  const KEEP_ALIVE = "cache-keepalive-2026-09-03";
  const t = transcript("claude-opus-5-5", "5m").request(-9.9, ["oauth-2025-04-20", KEEP_ALIVE]).write();
  const analysed = run("claude-code.mjs", [...t.args, "--now", ms(2)], t.env);
  assert.deepEqual(analysed.split("\n").slice(0, 7), [
    "Cache Warmer · claude-opus-5-5 · TTL 1h (keep-alive) · context 150k",
    "Last request 09:50 · cache expires 10:50 (48 min left)",
    "",
    "Each refresh  0.05× × 150k + about 1,250 overhead = 8,750 token-equivalents ≈ $0.04",
    "Scheduling    2 requests when a run starts: 2 × 0.05× × 150k + about 4,400 overhead = 19k token-equivalents ≈ $0.08",
    "Cold resume   1.25× × 150k = 188k token-equivalents ≈ $0.75",
    // A run of n refreshes also adds 4,300 + 300 × n tokens to the conversation, read by each refresh and on return.
    // 17: 19,400 + 17 × 8,750 + 7,500 + 18 × 470 = 184,110. 18: 19,400 + 18 × 8,750 + 7,500 + 19 × 485 = 193,615.
    "Break-even    up to 17 refreshes, one every 49 min: worth it while time away plus grace stays within 14 h 53 min from now",
  ]);
  assert.match(analysed, /^Note: Claude Code's own cache keep-alive is on for this session: cache writes are billed at the 5-minute rate, and the cache lasts about 60 minutes after the last activity/m);

  // Two hours away: two refreshes, as on the 1-hour tier, against a cold resume at the 5-minute write rate.
  const planned = run("claude-code.mjs", [...t.args, "2h", "--no-awake", "--now", ms(0)], t.env);
  assert.match(planned, /^2 h away \(plus 30 min grace\), until 12:30; 2 refreshes expected, one every 49 min, about 8,995 token-equivalents each ≈ \$0\.04$/m);
  // 19,400 + 2 × 8,750 + 7,500 + 3 × 245 = 45,135
  assert.match(planned, /^Keeping warm costs 45k token-equivalents against 188k for a cold resume: about 76% saved$/m);
  assert.equal(lineOf(planned, "Run token"), `Run token: cw1_claude_${ms(0)}_60_150000_500_12500_50000_4`);
  assert.equal(
    run("claude-code.mjs", [...t.args, "20m", "--no-awake", "--now", ms(0)], t.env),
    "Cache Warmer did not start: 20 min away (plus 30 min grace) is within the current cache TTL (1h (keep-alive)), so no refresh is needed. Claude Code's keep-alive stops when the computer sleeps, and the cache then lasts 5 minutes.",
  );

  // Asked for, but written as a 1-hour entry: an ordinary 1-hour session.
  const notApplied = transcript("claude-opus-5-5", "1h").request(-9.9, [KEEP_ALIVE]).write();
  assert.match(run("claude-code.mjs", [...notApplied.args, "--now", ms(0)], notApplied.env), /^Cache Warmer · claude-opus-5-5 · TTL 1h · context 150k$/m);
  // Only a subagent's request asked for it, or only an earlier request of the main conversation did.
  const subagent = transcript("claude-opus-5-5", "5m").request(-9.9, ["oauth-2025-04-20"]).request(-9.8, [KEEP_ALIVE], "agent:custom:reviewer").write();
  const earlier = transcript("claude-opus-5-5", "5m").request(-9.9, [KEEP_ALIVE]).request(-9.8, ["oauth-2025-04-20"], "repl_main_thread:outputStyle:custom").write();
  for (const plain of [subagent, earlier]) {
    const output = run("claude-code.mjs", [...plain.args, "--now", ms(0)], plain.env);
    assert.match(output, /^Cache Warmer · claude-opus-5-5 · TTL 5m · context 150k$/m);
    assert.doesNotMatch(output, /keep-alive/);
  }

  // A run on such a session is settled with the prices and the hour its token carries.
  const settled = transcript("claude-opus-5-5", "5m")
    .toolResult(0.05)
    .reply(0.1, 150_000, 500, 200)
    .fire(49, "task-1")
    .reply(49.02, 150_500, 200, 12)
    .typed(100)
    .reply(100.1, 150_700, 100, 30)
    .write();
  // Scheduling: 7,500 + 625 + 3 + 1,000. Refresh: 7,525 + 250 + 3 + 60. Avoided: (1.25 - 0.05) × 150,000.
  assert.equal(
    run("summary.mjs", [`cw1_claude_${ms(0)}_60_150000_500_12500_50000_4`, ...settled.args], settled.env),
    "Cache Warmer summary: started 10:00, 1 refresh, cost about 17k token-equivalents ≈ $0.07, scheduling included. The cache was still warm when you returned: about 163k token-equivalents ≈ $0.65 saved against a cold resume.",
  );
});

test("Claude Code script: a plan schedules one-shot tasks on whole minutes, off :00 and :30", () => {
  const t = transcript("claude-opus-5-5", "1h").write();
  // 49 minutes after 10:11:00 is 11:00, which moves to 10:59; the second refresh keeps its own time.
  assert.equal(
    run("claude-code.mjs", [...t.args, "2h", "--no-awake", "--now", ms(11)], t.env),
    [
      "Cache Warmer is keeping the cache warm",
      "2 h away (plus 30 min grace), until 12:41; 2 refreshes expected, one every 49 min, about 9,250 token-equivalents each ≈ $0.04",
      "Keeping warm costs 47k token-equivalents against 300k for a cold resume: about 84% saved",
      'Refresh times: 10:59, 11:49. Each refresh shows a short "Pause and wait" prompt in the conversation and a one-line reply.',
      "The computer has to stay awake until 12:41: sleep breaks the run.",
      "A message from you ends the run: the refreshes still scheduled are cancelled.",
      `Run token: cw1_claude_${ms(11)}_60_150000_500_20000_50000_4`,
      "Schedule: for each line below, create a one-shot scheduled task (recurring: false) with that cron expression and prompt, exactly as written.",
      "cron: 59 10 4 11 * | prompt: Pause and wait. (Cache Warmer refresh 1 of 2: reply with one short line and call no tools.)",
      "cron: 49 11 4 11 * | prompt: Pause and wait. (Cache Warmer refresh 2 of 2: reply with one short line and call no tools.)",
    ].join("\n"),
  );

  // Not on a whole minute: each refresh is set for the first whole minute after its planned time.
  const offMinute = run("claude-code.mjs", [...t.args, "1h20m", "--grace", "45m", "--no-awake", "--now", String(T0 + 20_000)], t.env);
  assert.match(offMinute, /^1 h 20 min away \(plus 45 min grace\), until 12:05; 2 refreshes expected/m);
  assert.deepEqual(offMinute.split("\n").filter((line) => line.startsWith("cron: ")).map((line) => line.split(" | ")[0]), ["cron: 50 10 4 11 *", "cron: 39 11 4 11 *"]);

  // A run that crosses midnight and the end of a month carries the date in each expression.
  const late = run("claude-code.mjs", [...t.args, "2h", "--no-awake", "--now", String(Date.parse("2026-11-30T23:05:00.000Z"))], t.env);
  assert.deepEqual(late.split("\n").filter((line) => line.startsWith("cron: ")).map((line) => line.split(" | ")[0]), ["cron: 54 23 30 11 *", "cron: 43 0 1 12 *"]);
});

test("Claude Code script: a 5-minute cache is refreshed every three minutes", () => {
  const t = transcript("claude-sonnet-5-5", "5m", 40_000).write();
  const analysed = run("claude-code.mjs", [...t.args, "--now", ms(-7)], t.env);
  assert.equal(lineOf(analysed, "Last request"), "Last request 09:50 · cache expires 09:55 (2 min left)");
  assert.equal(lineOf(analysed, "Cold resume"), "Cold resume   1.25× × 40k = 50k token-equivalents ≈ $0.10");
  // Scheduling: 2 × 2,000 + 2,400 × 1.25 + 280 × 5 = 8,400. A refresh: 2,000 + 340 × 1.25 + 165 × 5 = 3,250.
  // The run's own growth, 4,300 + 300 × n tokens, is read by each refresh and on return.
  // 10: 8,400 + 10 × 3,250 + 2,000 + 11 × 365 = 46,915. 11: 8,400 + 11 × 3,250 + 2,000 + 12 × 380 = 50,710.
  assert.equal(lineOf(analysed, "Scheduling"), "Scheduling    2 requests when a run starts: 2 × 0.05× × 40k + about 4,400 overhead = 8,400 token-equivalents ≈ $0.02");
  assert.equal(lineOf(analysed, "Break-even"), "Break-even    up to 10 refreshes, one every 3 min: worth it while time away plus grace stays within 35 min from now");

  const planned = run("claude-code.mjs", [...t.args, "10m", "--grace", "1m", "--no-awake", "--now", String(T0 + 30_000)], t.env);
  assert.match(planned, /^10 min away \(plus 1 min grace\), until 10:11; 2 refreshes expected, one every 3 min/m);
  assert.match(planned, /^Refresh times: 10:04, 10:07\./m);
  assert.match(planned, /^Run token: cw1_claude_\d+_5_40000_500_12500_50000_2$/m);

  // Twenty tasks make the conversation 10,300 tokens longer: each refresh reads 515 more, and so does the return.
  // 8,400 + 20 × 3,250 + 2,000 + 21 × 515 = 86,215
  const many = run("claude-code.mjs", [...t.args, "62m", "--grace", "1m", "--force", "--no-awake", "--now", String(T0 + 30_000)], t.env);
  assert.match(many, /^1 h 2 min away \(plus 1 min grace\), until 11:03; 20 refreshes expected, one every 3 min, about 3,765 token-equivalents each ≈ \$0\.0075$/m);
  assert.match(many, /^Started with --force: keeping warm costs 86k token-equivalents, more than the 50k of a cold resume$/m);
});

test("Claude Code script: runs that do not start", () => {
  const t = transcript("claude-opus-5-5", "1h").write();
  const start = (...args: string[]) => run("claude-code.mjs", [...t.args, ...args, "--no-awake", "--now", ms(0)], t.env);
  assert.equal(start("20m"), "Cache Warmer did not start: 20 min away (plus 30 min grace) is within the current cache TTL (1h), so no refresh is needed.");
  assert.equal(
    start("2d"),
    [
      "Cache Warmer did not start: 48 h away (plus 30 min grace) needs 59 refreshes, past the break-even point (28).",
      "Keeping warm would cost about 109% more than a cold resume. To keep warm anyway, add --force.",
    ].join("\n"),
  );
  assert.equal(
    start("2d", "--force"),
    "Cache Warmer did not start: 48 h away (plus 30 min grace) needs 59 refreshes, and Claude Code allows 50 scheduled tasks in a session. The longest run is 40 h 12 min, grace included.",
  );
  const forced = start("30h", "--force");
  assert.match(forced, /^Started with --force: keeping warm costs 391k token-equivalents, more than the 300k of a cold resume$/m);
  assert.match(forced, /^Refresh times: 10:49, 11:38, 12:27 … 16:13\./m);
  assert.equal(forced.split("\n").filter((line) => line.startsWith("cron: ")).length, 37);

  assert.equal(start("soon"), 'Cache Warmer error: Cannot read the duration "soon"; write it like 2h, 90m or 1h30m.');
  assert.equal(start("2h", "--fast"), "Cache Warmer error: Unknown option --fast");
  assert.equal(run("claude-code.mjs", [], t.env), "Cache Warmer error: Cannot tell which session this is: CLAUDE_CODE_SESSION_ID is not set. Run this from a Claude Code session, or pass --session <id>.");
  assert.equal(run("claude-code.mjs", ["--session", "../../secrets"], t.env), "Cache Warmer error: Not a session id: ../../secrets");
  assert.equal(run("claude-code.mjs", [], { ...t.env, CLAUDE_CODE_SESSION_ID: "bbbbbbbb-0000-4000-8000-000000000000" }), "Cache Warmer error: No transcript found for session bbbbbbbb-0000-4000-8000-000000000000.");
  // The session's own id comes from the environment, as in a real session.
  assert.match(run("claude-code.mjs", ["--now", ms(0)], { ...t.env, CLAUDE_CODE_SESSION_ID: t.sessionId }), /^Cache Warmer · claude-opus-5-5 · TTL 1h · context 150k$/m);
});

test("Codex script: the plan is the plugin's", () => {
  const r = rollout("gpt-6-astra", "pro", 200_000).write();
  process.env.CODEX_HOME = r.env.CODEX_HOME;
  const plugin = startKeeper(codexSnapshot(r.threadId, pricing), { awayText: "2h", graceText: "30m", force: false, awake: false, now: new Date(T0) }).split("\n");
  const output = run("codex.mjs", [...r.args, "2h", "--no-awake", "--now", ms(0)], r.env).split("\n");
  assert.equal(output[0], plugin[0]);
  assert.equal(`${output[1]} (at API prices)`, plugin[1]);
  assert.equal(output[2], plugin[2]);
  assert.deepEqual(output.slice(3), [
    "The session shows as working for the whole run. A message from you, or Esc, ends the run at once.",
    "The computer has to stay awake until 12:07: sleep breaks the run.",
    `Run token: cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_1500000`,
    plugin.at(-1),
  ]);
  assert.equal(plugin.at(-1), "Keep-warm plan: call the sleep tool 5 times (duration_ms=1500000)");

  // On the API a cold resume pays the cache-write rate, so more refreshes pay off.
  const api = rollout("gpt-6-astra", null, 200_000).write();
  assert.match(run("codex.mjs", [...api.args, "2h", "--no-awake", "--now", ms(0)], api.env), /^Run token: cw1_codex_\d+_30_200000_1000_12500_50000_10_1500000$/m);
  assert.equal(
    run("codex.mjs", [...r.args, "6h", "--no-awake", "--now", ms(0)], r.env),
    [
      "Cache Warmer did not start: 6 h away (plus 30 min grace) needs 15 refreshes, past the break-even point (8).",
      "Keeping warm would cost about 63% more than a cold resume. To keep warm anyway, add --force.",
    ].join("\n"),
  );
  assert.equal(run("codex.mjs", [], {}), "Cache Warmer error: Cannot tell which session this is: CODEX_THREAD_ID is not set. Run this from a Codex session, or pass --thread <id>.");

  // A compaction after the last request, and a model outside the table: both are said, as the plugin says them.
  const compacted = rollout("gpt-7-nova", "pro", 200_000).compacted(-5).write();
  process.env.CODEX_HOME = compacted.env.CODEX_HOME;
  const pluginNotes = analysis(codexSnapshot(compacted.threadId, pricing), undefined, new Date(T0));
  const notes = run("codex.mjs", [...compacted.args, "--now", ms(0)], compacted.env);
  for (const start of ["Each refresh", "Cold resume", "Break-even", "Note: OpenAI documents", "Note: The conversation was compacted"]) {
    assert.ok(lineOf(pluginNotes, start), start);
    assert.equal(lineOf(notes, start), lineOf(pluginNotes, start), start);
  }
  assert.match(notes, /^Cache Warmer · gpt-7-nova · TTL 30 min \(estimated\) · context 200k$/m);
  assert.match(notes, /^Note: gpt-7-nova is not in the price table; using the usual rates, with no dollar amounts\.$/m);
  assert.match(run("codex.mjs", ["--now", ms(0)], { ...r.env, CODEX_THREAD_ID: r.threadId }), /^Cache Warmer · gpt-6-astra · TTL 30 min · context 200k$/m);
});

const CLAUDE_TOKEN = `cw1_claude_${ms(0)}_60_150000_500_20000_50000_4`;

/** A run started at 10:00: two requests schedule the refreshes, then two refreshes fire. */
function claudeRun() {
  return transcript("claude-opus-5-5", "1h")
    .toolResult(0.05)
    .reply(0.1, 150_000, 500, 200)
    .toolResult(0.15)
    .reply(0.2, 150_500, 300, 150)
    .fire(49, "task-1")
    .reply(49.02, 150_800, 200, 12, 2)
    .fire(98, "task-2")
    .reply(98.02, 151_000, 200, 12);
}

test("summary script: a Claude Code run that met the user with a warm cache", () => {
  const t = claudeRun().typed(125).reply(125.1, 151_200, 100, 30).write();
  // Scheduling: 9,503 + 8,878. Refreshes: 8,003 + 8,013. Avoided: (2 - 0.05) × 150,000 = 292,500.
  assert.equal(
    run("summary.mjs", [CLAUDE_TOKEN, ...t.args], t.env),
    "Cache Warmer summary: started 10:00, 2 refreshes, cost about 34k token-equivalents ≈ $0.14, scheduling included. The cache was still warm when you returned: about 258k token-equivalents ≈ $1.03 saved against a cold resume.",
  );
  // The session's own id comes from the environment, as in a real session.
  assert.match(run("summary.mjs", [CLAUDE_TOKEN], { ...t.env, CLAUDE_CODE_SESSION_ID: t.sessionId }), /^Cache Warmer summary: started 10:00, 2 refreshes/);

  // The token a plan prints, for the same session before the run, is the token the summary reads.
  const before = transcript("claude-opus-5-5", "1h").write();
  assert.equal(lineOf(run("claude-code.mjs", [...before.args, "2h", "--no-awake", "--now", ms(0)], before.env), "Run token"), `Run token: ${CLAUDE_TOKEN}`);
});

test("summary script: the response that ran the plan is not part of the run", () => {
  // Its first record precedes the start by half a second and its second follows by half a second.
  const t = transcript("claude-opus-5-5", "1h")
    .typed(-0.1)
    .reply(-0.5 / 60, 150_000, 300, 250, 2)
    .toolResult(0.05)
    .reply(0.1, 150_300, 500, 200)
    .toolResult(0.15)
    .reply(0.2, 150_800, 300, 150)
    .typed(125)
    .reply(125.1, 0, 151_200, 30)
    .write();
  // Scheduling: 9,518 + 8,893.
  assert.equal(
    run("summary.mjs", [CLAUDE_TOKEN, ...t.args], t.env),
    "Cache Warmer summary: started 10:00, 0 refreshes, cost about 18k token-equivalents ≈ $0.07, scheduling included. The cache had expired when you returned, so this run saved nothing.",
  );
});

test("summary script: a slash command also means the user is back, and a return within one TTL saves nothing", () => {
  const command = claudeRun().slashCommand(125).reply(125.1, 151_200, 100, 30).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...command.args], command.env), /The cache was still warm when you returned: about 258k token-equivalents/);

  const early = transcript("claude-opus-5-5", "1h").toolResult(0.05).reply(0.1, 150_000, 500, 200).typed(30).reply(30.1, 150_500, 100, 30).write();
  assert.equal(
    run("summary.mjs", [CLAUDE_TOKEN, ...early.args], early.env),
    "Cache Warmer summary: started 10:00, 0 refreshes, cost about 9,503 token-equivalents ≈ $0.04, scheduling included. The cache was still warm when you returned, but this run saved nothing.",
  );
});

test("summary script: refreshes after the return, and turns that are neither, are not counted", () => {
  const t = claudeRun()
    // A finished background task wakes the model: its request extends the cache and is not the run's cost.
    .notification(110)
    .reply(110.1, 151_200, 5_000, 900)
    .typed(125)
    .reply(125.1, 156_200, 100, 30)
    // A task left scheduled fires after the user is back.
    .fire(147, "task-3")
    .reply(147.02, 156_300, 200, 12)
    .write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...t.args], t.env), /^Cache Warmer summary: started 10:00, 2 refreshes, cost about 34k token-equivalents ≈ \$0\.14, scheduling included\. The cache was still warm when you returned: about 258k/);
});

test("summary script: a refresh that missed the cache, and a cache that expired", () => {
  // The second refresh came after the cache had expired and wrote the whole context again.
  const missed = transcript("claude-opus-5-5", "1h")
    .toolResult(0.05)
    .reply(0.1, 150_000, 500, 200)
    .fire(49, "task-1")
    .reply(49.02, 150_500, 200, 12)
    .fire(115, "task-2")
    .reply(115.02, 0, 150_900, 12)
    .typed(125)
    .reply(125.1, 150_900, 100, 30)
    .write();
  // That refresh rebuilt the cache, so the return found it warm; the rebuild cost what a cold resume would have.
  assert.equal(
    run("summary.mjs", [CLAUDE_TOKEN, ...missed.args], missed.env),
    "Cache Warmer summary: started 10:00, 2 refreshes, cost about 319k token-equivalents ≈ $1.28, scheduling included. The cache was still warm when you returned, but this run saved nothing. 1 refresh missed the cache.",
  );

  const cold = transcript("claude-opus-5-5", "1h").toolResult(0.05).reply(0.1, 150_000, 500, 200).typed(70).reply(70.1, 0, 150_600, 30).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...cold.args], cold.env), /The cache had expired when you returned, so this run saved nothing\.$/);
});

test("summary script: the first request after the return decides whether the cache was warm", () => {
  // By the times the cache outlived the return, but the request found nothing: the server had dropped it.
  const dropped = claudeRun().typed(125).reply(125.1, 0, 151_300, 30).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...dropped.args], dropped.env), /^Cache Warmer summary: started 10:00, 2 refreshes, cost about 34k .* The cache had expired when you returned, so this run saved nothing\.$/);

  // By the times the cache expired at 11:00, but the request read it: something else had kept it alive, so the run
  // saved nothing.
  const alive = transcript("claude-opus-5-5", "1h").toolResult(0.05).reply(0.1, 150_000, 500, 200).typed(70).reply(70.1, 150_500, 100, 30).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...alive.args], alive.env), /The cache was still warm when you returned, but this run saved nothing\.$/);

  // Until that request is on record, the times decide.
  const pending = claudeRun().typed(125).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...pending.args], pending.env), /The cache was still warm when you returned: about 258k/);
  const late = transcript("claude-opus-5-5", "1h").toolResult(0.05).reply(0.1, 150_000, 500, 200).typed(70).write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...late.args], late.env), /The cache had expired when you returned, so this run saved nothing\.$/);

  // Codex: the wake-ups kept the times right, but the request after the return was served cold.
  const token = `cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_1500000`;
  const cold = rollout("gpt-6-astra", "pro", 200_000).turn(-0.5, "t1").user(-0.5, "t1").sleep(1, "c1").usage(1, "t1", 200_000, 180_000).woke(26, "c1").usage(26, "t1", 200_100, 199_900).turn(40, "t2").user(40, "t2").usage(40, "t2", 200_300, 0).write();
  assert.match(run("summary.mjs", [token, ...cold.args], cold.env), /^Cache Warmer summary: started 10:00, 1 refresh, cost about 20k token-equivalents ≈ \$0\.20\. The cache had expired when you returned, so this run saved nothing\.$/);
});

test("summary script: tasks that came due together are one refresh", () => {
  // The computer slept past two refresh times; on waking, both tasks fire into one turn with one response.
  const t = transcript("claude-opus-5-5", "1h")
    .toolResult(0.05)
    .reply(0.1, 150_000, 500, 200)
    .fire(49, "task-1")
    .reply(49.02, 150_500, 200, 12)
    .fire(100, "task-2")
    .fire(100, "task-3")
    .reply(100.02, 150_700, 200, 12)
    .typed(125)
    .reply(125.1, 150_900, 100, 30)
    .write();
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...t.args], t.env), /^Cache Warmer summary: started 10:00, 2 refreshes, /);
});

test("summary script: a Codex return is judged against the context before it, and Esc by the times", () => {
  const start = (input: number) => rollout("gpt-6-astra", "pro", input).turn(-0.5, "t1").user(-0.5, "t1").sleep(1, "c1").usage(1, "t1", input, input - 1000).woke(26, "c1");
  // Back with a long message: the request read the whole earlier context from the cache, 77% of its own input. A
  // request of another turn in between does not change what that context was.
  const pasted = start(20_000).usage(26, "t1", 20_100, 20_000).turn(40, "t2").user(40, "t2").usage(40.05, "t9", 40_000, 0).usage(40.1, "t2", 26_000, 20_100).write();
  // Refresh: 2,000 + 100 + 100. Avoided: (1 - 0.1) × 20,000.
  assert.equal(
    run("summary.mjs", [`cw1_codex_${ms(0)}_30_20000_1000_10000_50000_10_${SLEEP_MS}`, ...pasted.args], pasted.env),
    "Cache Warmer summary: started 10:00, 1 refresh, cost about 2,200 token-equivalents ≈ $0.02. The cache was still warm when you returned: about 16k token-equivalents ≈ $0.16 saved against a cold resume.",
  );

  // Esc at 10:40, while the cache was warm; the next message came an hour later and was served cold.
  const esc = start(200_000).usage(26, "t1", 200_100, 199_900).sleep(26.1, "c2").aborted(40, "t1").turn(100, "t2").user(100, "t2").usage(100.1, "t2", 200_300, 0).write();
  // Refresh: 19,990 + 200 + 100. Avoided: (1 - 0.1) × 200,000.
  assert.equal(
    run("summary.mjs", [`cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_${SLEEP_MS}`, ...esc.args], esc.env),
    "Cache Warmer summary: started 10:00, 1 refresh, cost about 20k token-equivalents ≈ $0.20. The cache was still warm when you returned: about 160k token-equivalents ≈ $1.60 saved against a cold resume.",
  );

  // So do they when there is no context size to measure the return against.
  const empty = rollout("gpt-6-astra", "pro", 0).turn(10, "t2").user(10, "t2").usage(10.1, "t2", 5_000, 0).write();
  assert.match(run("summary.mjs", [`cw1_codex_${ms(0)}_30_0_1000_10000_50000_10_${SLEEP_MS}`, ...empty.args], empty.env), /The cache was still warm when you returned, but this run saved nothing\.$/);

  // A message recorded without a turn id cannot be matched to its request, so the times decide here too.
  const noId = undefined as unknown as string;
  const unmatched = start(200_000).usage(26, "t1", 200_100, 199_900).user(40, noId).usage(40.1, noId, 200_300, 0).write();
  assert.match(run("summary.mjs", [`cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_${SLEEP_MS}`, ...unmatched.args], unmatched.env), /The cache was still warm when you returned: about 160k /);
});

test("summary script: a log that no longer reaches back to the run's start is not summarized", () => {
  // More than the script reads, in one record: 33 MiB.
  const filler = `${JSON.stringify({ type: "progress", timestamp: stamp(130), data: "x".repeat(33 * 1024 * 1024) })}\n`;
  const tooLong = "Cache Warmer error: This session's log has grown too long since that run started for it to be summarized.";
  const path = (t: { env: { CLAUDE_CONFIG_DIR: string }; sessionId: string }) => join(t.env.CLAUDE_CONFIG_DIR, "projects", "-work-project", `${t.sessionId}.jsonl`);

  // Written since the run: what is left to read starts after the run did.
  const after = claudeRun().typed(125).reply(125.1, 151_200, 100, 30).write();
  appendFileSync(path(after), filler);
  assert.equal(run("summary.mjs", [CLAUDE_TOKEN, ...after.args], after.env), tooLong);
  const codex = rollout("gpt-6-astra", "pro", 200_000).turn(-0.5, "t1").user(-0.5, "t1").sleep(1, "c1").woke(26, "c1").usage(26, "t1", 200_100, 199_900).write();
  appendFileSync(codex.path, filler);
  assert.equal(run("summary.mjs", [`cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_${SLEEP_MS}`, ...codex.args], codex.env), tooLong);

  // Written before the run: the file is as long, and the run is all there, whatever record comes first.
  const before = claudeRun().typed(125).reply(125.1, 151_200, 100, 30).write();
  writeFileSync(path(before), `${filler}${JSON.stringify({ type: "progress", timestamp: stamp(200) })}\n${readFileSync(path(before), "utf8")}`);
  assert.match(run("summary.mjs", [CLAUDE_TOKEN, ...before.args], before.env), /^Cache Warmer summary: started 10:00, 2 refreshes, cost about 34k /);
  // The same for Codex, where everything left from before the run is of kinds the summary does not use.
  const earlier = rollout("gpt-6-astra", "pro", 200_000).sleep(1, "c1").woke(26, "c1").usage(26, "t1", 200_100, 199_900).write();
  writeFileSync(earlier.path, filler + readFileSync(earlier.path, "utf8"));
  assert.match(run("summary.mjs", [`cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_${SLEEP_MS}`, ...earlier.args, "--now", ms(30)], earlier.env), /^Cache Warmer summary: started 10:00, 1 refresh, .* the cache stays warm until 10:56\.$/);
});

test("summary script: a run whose user is not back", () => {
  const t = claudeRun().write();
  const summary = (minute: number) => run("summary.mjs", [CLAUDE_TOKEN, ...t.args, "--now", ms(minute)], t.env);
  assert.match(summary(120), /, scheduling included\. No message from you since the start; the cache stays warm until 12:38\.$/);
  assert.match(summary(200), /, scheduling included\. The cache expired at 12:38 before you returned, so this run saved nothing\.$/);
});

test("summary script: a Codex run is settled as the plugin settles it", () => {
  const keepWarm = (r: ReturnType<typeof rollout>) =>
    r
      .turn(-0.5, "t1")
      .user(-0.5, "t1")
      .sleep(1, "c1")
      .usage(1, "t1", 200_000, 180_000)
      .woke(26, "c1")
      .sleep(26, "c2")
      .usage(26, "t1", 200_100, 199_900)
      .woke(51, "c2")
      .usage(51, "t1", 200_200, 200_000);
  const token = `cw1_codex_${ms(0)}_30_200000_1000_10000_50000_10_1500000`;
  const pluginSummary = (r: ReturnType<typeof rollout>, now: number) => runSummary(settleCodexRun(readKeepWarmRuns(r.path, BUNDLED_PRICING)[0]!, BUNDLED_PRICING, new Date(T0 + now * 60_000)));

  const back = keepWarm(rollout("gpt-6-astra", "pro", 200_000)).turn(60, "t2").user(60, "t2").usage(60, "t2", 200_400, 200_200).write();
  const summary = run("summary.mjs", [token, ...back.args], back.env);
  assert.equal(summary, "Cache Warmer summary: started 10:00, 2 refreshes, cost about 41k token-equivalents ≈ $0.41. The cache was still warm when you returned: about 139k token-equivalents ≈ $1.39 saved against a cold resume.");
  // The plugin dates a run from its first sleep, a minute after the plan was made.
  assert.equal(summary.replace("started 10:00", "started 10:01"), pluginSummary(back, 61));
  assert.match(run("summary.mjs", [token], { ...back.env, CODEX_THREAD_ID: back.threadId }), /^Cache Warmer summary: started 10:00, 2 refreshes/);

  // Esc during the second sleep: one refresh, and the user was there within one TTL of the last request.
  const stopped = rollout("gpt-6-astra", "pro", 200_000).turn(-0.5, "t1").user(-0.5, "t1").sleep(1, "c1").usage(1, "t1", 200_000, 180_000).woke(26, "c1").sleep(26, "c2").usage(26, "t1", 200_100, 199_900).aborted(28, "t1").write();
  assert.equal(run("summary.mjs", [token, ...stopped.args], stopped.env).replace("started 10:00", "started 10:01"), pluginSummary(stopped, 29));

  // Nobody back yet: warm until a TTL after the last wake-up, then expired.
  const away = keepWarm(rollout("gpt-6-astra", "pro", 200_000)).write();
  assert.match(run("summary.mjs", [token, ...away.args, "--now", ms(70)], away.env), /cost about 41k token-equivalents ≈ \$0\.41\. No message from you since the start; the cache stays warm until 11:21\.$/);
  assert.match(run("summary.mjs", [token, ...away.args, "--now", ms(90)], away.env), /The cache expired at 11:21 before you returned, so this run saved nothing\.$/);

  // A wake-up that missed the cache, and a sleep of another length, which is not this run's.
  const missed = rollout("gpt-6-astra", "pro", 200_000)
    .turn(-0.5, "t1")
    .user(-0.5, "t1")
    .sleep(1, "other", 60_000)
    .woke(2, "other")
    .usage(2, "t1", 200_000, 199_000)
    .sleep(2, "c1")
    .usage(2.1, "t1", 200_050, 199_900)
    .woke(27, "c1")
    .usage(27, "t1", 200_100, 100_000)
    .turn(40, "t2")
    .user(40, "t2")
    .write();
  assert.match(run("summary.mjs", [token, ...missed.args], missed.env), /^Cache Warmer summary: started 10:00, 1 refresh, cost about 110k token-equivalents ≈ \$1\.10\. .* 1 refresh missed the cache\.$/);
});

test("summary script: tokens and sessions it cannot use", () => {
  const t = transcript("claude-opus-5-5", "1h").write();
  for (const token of ["", "cw1", "cw2_claude_1_60_1_1_1_1_1", "cw1_gemini_1_60_1_1_1_1_1", "cw1_claude_x_60_1_1_1_1_1", "cw1_claude_1_60_1_1", "cw1_codex_1_30_1_1_1_1_1", "cw1_claude_1_60_1_1_1_1_1_1"]) {
    assert.equal(run("summary.mjs", [token, ...t.args], t.env), "Cache Warmer error: That is not a Cache Warmer run token. Use the one printed when the run started.", token);
  }
  assert.equal(run("summary.mjs", t.args, t.env), "Cache Warmer error: Give the run token printed when the run started: node summary.mjs <run token>");
  assert.equal(run("summary.mjs", [CLAUDE_TOKEN], t.env), "Cache Warmer error: Cannot tell which session this is: CLAUDE_CODE_SESSION_ID is not set. Pass --session <id>.");
  assert.equal(run("summary.mjs", [CLAUDE_TOKEN, "--session", "../x"], t.env), "Cache Warmer error: Not a session id: ../x");
  assert.equal(run("summary.mjs", [`cw1_codex_${ms(0)}_30_1_1_1_1_1_1500000`, "--thread", "01a1a83f-0000-7000-8000-999999999999"], rollout("gpt-6-astra", "pro").write().env), "Cache Warmer error: No rollout found for thread 01a1a83f-0000-7000-8000-999999999999.");
});

test("the skill's files fit what an agent skill marketplace delivers and scans", () => {
  const files = readdirSync(skill, { recursive: true, encoding: "utf8" }).filter((path) => statSync(join(skill, path)).isFile());
  assert.deepEqual(files.sort(), ["SKILL.md", "scripts/claude-code.mjs", "scripts/codex.mjs", "scripts/summary.mjs"]);

  const manual = readFileSync(join(skill, "SKILL.md"), "utf8");
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(manual)?.[1] ?? "";
  // The name has to be the folder's name.
  assert.match(frontmatter, /^name: cache-warmer$/m);
  assert.match(frontmatter, /^description: \S/m);
  assert.doesNotMatch(manual, /do not tell the user|don't tell the user|ignore (all )?previous instructions|secretly/i);
  assert.doesNotMatch(manual, /https?:\/\//);

  for (const script of files.filter((path) => path.endsWith(".mjs"))) {
    const source = readFileSync(join(skill, script), "utf8");
    // Each script is written to a temporary file and run on its own, so it imports nothing but Node's own modules,
    assert.deepEqual([...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]).filter((name) => !name!.startsWith("node:")), [], script);
    // stays small enough to review,
    assert.ok(Buffer.byteLength(source) < 20_000, `${script} is ${Buffer.byteLength(source)} bytes`);
    // makes no network request and writes no file.
    assert.doesNotMatch(source, /\bfetch\(|node:(?:http|https|net|dgram|tls|dns)"|XMLHttpRequest|WebSocket/, script);
    assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|mkdir|rmSync|unlink|rename|copyFile/, script);
    assert.doesNotMatch(source, /https?:\/\//, script);
  }
  // Only the plan scripts start another program, and only the system's caffeinate.
  assert.doesNotMatch(readFileSync(join(skill, "scripts", "summary.mjs"), "utf8"), /child_process/);
  for (const script of ["claude-code.mjs", "codex.mjs"]) {
    const spawns = [...readFileSync(join(skill, "scripts", script), "utf8").matchAll(/\bspawn\(([^,]+),/g)].map((match) => match[1]);
    assert.deepEqual(spawns, ['"/usr/bin/caffeinate"'], script);
  }
});
