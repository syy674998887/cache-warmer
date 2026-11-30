import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { analysis, economicsParams } from "../src/analysis.js";
import { findTranscript, readClaudeSession, requestStartsSince } from "../src/claude.js";
import { findRollout, readCodexThread } from "../src/codex.js";
import { awayVerdict } from "../src/economics.js";
import { readLinesReverse } from "../src/jsonl.js";
import { startKeeper } from "../src/keeper.js";
import { BUNDLED_PRICING } from "../src/pricing.js";
import { claudeSnapshot, codexSnapshot } from "../src/session.js";

const root = mkdtempSync(join(tmpdir(), "cache-warmer-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const jsonl = (records: object[]) => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

test("readLinesReverse handles chunk boundaries, long lines and a missing final newline", () => {
  const path = join(root, "lines.txt");
  const long = "x".repeat(5000);
  writeFileSync(path, `first\n${long}\nthird`);
  assert.deepEqual([...readLinesReverse(path, 7)], ["third", long, "first"]);
});

test("Claude transcript: last main request, its start time and TTL tier", () => {
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const dir = join(root, "claude", "projects", "-some-project");
  mkdirSync(dir, { recursive: true });
  const usage = (read: number, write: number, tier: "1h" | "5m") => ({
    input_tokens: 3,
    output_tokens: 40,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    cache_creation: {
      ephemeral_1h_input_tokens: tier === "1h" ? write : 0,
      ephemeral_5m_input_tokens: tier === "5m" ? write : 0,
    },
  });
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    jsonl([
      { type: "user", timestamp: "2026-09-22T10:00:00.000Z", message: { role: "user", content: "hi" } },
      { type: "assistant", requestId: "req_1", timestamp: "2026-09-22T10:00:05.000Z", message: { model: "claude-opus-5-5", usage: usage(0, 20000, "1h") } },
      { type: "user", timestamp: "2026-09-22T10:10:00.000Z", message: { role: "user", content: "next" } },
      { type: "assistant", requestId: "req_2", timestamp: "2026-09-22T10:10:04.000Z", message: { model: "claude-opus-5-5", usage: usage(20000, 500, "1h") } },
      { type: "assistant", requestId: "req_2", timestamp: "2026-09-22T10:10:09.000Z", message: { model: "claude-opus-5-5", usage: usage(20000, 500, "1h") } },
      { type: "assistant", isSidechain: true, requestId: "req_side", timestamp: "2026-09-22T10:11:00.000Z", message: { model: "claude-haiku-4-5", usage: usage(0, 900, "5m") } },
      { type: "assistant", requestId: "req_err", timestamp: "2026-09-22T10:12:00.000Z", message: { model: "<synthetic>", usage: usage(0, 0, "5m") } },
      { type: "user", timestamp: "2026-09-22T10:20:00.000Z", message: { role: "user", content: "waiting for a reply" } },
    ]),
  );
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const path = findTranscript(sessionId);
  assert.ok(path);
  const state = readClaudeSession(path);
  assert.equal(state.model, "claude-opus-5-5");
  assert.equal(state.contextTokens, 20503);
  assert.equal(state.lastRequestStart.toISOString(), "2026-09-22T10:10:00.000Z");
  assert.equal(state.ttl, "1h");
});

test("Claude snapshot: a refresh fires ten minutes before a 1h cache expires, 45 seconds before a 5m one", () => {
  const config = join(root, "claude-lead");
  const dir = join(config, "projects", "-proj");
  mkdirSync(dir, { recursive: true });
  const session = (sessionId: string, tier: "1h" | "5m") =>
    writeFileSync(
      join(dir, `${sessionId}.jsonl`),
      jsonl([
        { type: "user", timestamp: "2026-11-04T10:00:00.000Z", message: { role: "user", content: "hi" } },
        {
          type: "assistant",
          timestamp: "2026-11-04T10:00:05.000Z",
          message: {
            model: "claude-opus-5-5",
            usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { [`ephemeral_${tier}_input_tokens`]: 1000 } },
          },
        },
      ]),
    );
  session("aaaaaaaa-0000-4000-8000-000000000001", "1h");
  session("aaaaaaaa-0000-4000-8000-000000000002", "5m");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const pricing = { table: BUNDLED_PRICING, source: "bundled" as const };
    assert.equal(claudeSnapshot("aaaaaaaa-0000-4000-8000-000000000001", pricing).leadMinutes, 10);
    assert.equal(claudeSnapshot("aaaaaaaa-0000-4000-8000-000000000002", pricing).leadMinutes, 0.75);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test("Claude Code's own keep-alive: writes at the 5-minute rate that last an hour", () => {
  const config = join(root, "claude-keep-alive");
  const dir = join(config, "projects", "-proj");
  mkdirSync(dir, { recursive: true });
  const KEEP_ALIVE = "cache-keepalive-2026-09-03";
  const prompt = (at: string) => ({ type: "user", timestamp: at, message: { role: "user", content: "hi" } });
  const request = (at: string, querySource: string, betas: string[]) => ({ type: "api-request", timestamp: at, querySource, params: { model: "claude-opus-5-5", betas } });
  const reply = (at: string, tier: "1h" | "5m") => ({
    type: "assistant",
    timestamp: at,
    message: {
      model: "claude-opus-5-5",
      usage: { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 148_997, cache_creation_input_tokens: 1000, cache_creation: { [`ephemeral_${tier}_input_tokens`]: 1000 } },
    },
  });
  const session = (id: string, records: object[]) => writeFileSync(join(dir, `${id}.jsonl`), jsonl(records));
  const on = "bbbbbbbb-0000-4000-8000-000000000001";
  const notApplied = "bbbbbbbb-0000-4000-8000-000000000002";
  const fiveMinutes = "bbbbbbbb-0000-4000-8000-000000000003";
  const turnedOff = "bbbbbbbb-0000-4000-8000-000000000004";
  // The request asks for the keep-alive and the server writes at the 5-minute rate.
  session(on, [prompt("2026-11-04T10:00:00.000Z"), request("2026-11-04T10:00:01.000Z", "repl_main_thread", ["oauth-2025-04-20", KEEP_ALIVE]), reply("2026-11-04T10:00:05.000Z", "5m")]);
  // Asked for, but the write is a 1-hour one: an ordinary 1h session.
  session(notApplied, [prompt("2026-11-04T10:00:00.000Z"), request("2026-11-04T10:00:01.000Z", "repl_main_thread", [KEEP_ALIVE]), reply("2026-11-04T10:00:05.000Z", "1h")]);
  // A 5-minute session that never asked for it.
  session(fiveMinutes, [prompt("2026-11-04T10:00:00.000Z"), request("2026-11-04T10:00:01.000Z", "repl_main_thread", ["oauth-2025-04-20"]), reply("2026-11-04T10:00:05.000Z", "5m")]);
  // Only an earlier request and a subagent's request asked for it; the newest main request did not.
  session(turnedOff, [
    prompt("2026-11-04T09:00:00.000Z"),
    request("2026-11-04T09:00:01.000Z", "repl_main_thread", [KEEP_ALIVE]),
    reply("2026-11-04T09:00:05.000Z", "5m"),
    prompt("2026-11-04T10:00:00.000Z"),
    request("2026-11-04T10:00:01.000Z", "repl_main_thread:outputStyle:custom", ["oauth-2025-04-20"]),
    request("2026-11-04T10:00:02.000Z", "agent:custom:reviewer", [KEEP_ALIVE]),
    reply("2026-11-04T10:00:05.000Z", "5m"),
  ]);

  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const pricing = { table: BUNDLED_PRICING, source: "bundled" as const };
    assert.equal(readClaudeSession(findTranscript(on)!).keepAlive, true);
    assert.equal(readClaudeSession(findTranscript(turnedOff)!).keepAlive, false);

    const s = claudeSnapshot(on, pricing);
    assert.deepEqual([s.ttlLabel, s.ttlMinutes, s.leadMinutes, s.coldBp, s.clientKeepAlive], ["1h (keep-alive)", 60, 10, 12500, true]);
    assert.match(s.notes[0]!, /^Claude Code's own cache keep-alive is on for this session: cache writes are billed at the 5-minute rate, and the cache lasts about 60 minutes after the last activity/);
    const lines = analysis(s, undefined, new Date("2026-11-04T10:12:00.000Z")).split("\n");
    assert.equal(lines[0], "Cache Warmer · Claude Opus 5.5 (claude-opus-5-5) · TTL 1h (keep-alive) · context 150k");
    assert.match(lines[1]!, /\(48 min left\)$/);
    assert.equal(lines[3], "Each refresh  0.05× × 150k + about 750 turn overhead = 8,250 token-equivalents ≈ $0.03");
    assert.equal(lines[4], "Cold resume   1.25× × 150k = 188k token-equivalents ≈ $0.75");
    assert.equal(lines[5], "Break-even    up to 21 refreshes, one every 50 min: worth it while time away plus grace stays within 18 h 30 min from now");
    // Two hours away plus grace: two refreshes, as on the 1h tier, against a cold resume at the 5-minute write rate.
    const verdict = awayVerdict(economicsParams(s), 150);
    assert.deepEqual([verdict.refreshes, verdict.keepCost, verdict.coldCost, verdict.keep], [2, 24_000, 187_500, true]);
    assert.equal(
      startKeeper(s, { awayText: "20m", graceText: "30m", force: false, awake: false, now: new Date("2026-11-04T10:12:00.000Z") }),
      "Cache Warmer did not start: 20 min away (plus 30 min grace) is within the current cache TTL (1h (keep-alive)), so no refresh is needed. Claude Code's keep-alive stops when the computer sleeps, and the cache then lasts 5 minutes.",
    );

    const hour = claudeSnapshot(notApplied, pricing);
    assert.deepEqual([hour.ttlLabel, hour.ttlMinutes, hour.leadMinutes, hour.coldBp, hour.clientKeepAlive], ["1h", 60, 10, 20000, false]);
    for (const id of [fiveMinutes, turnedOff]) {
      const five = claudeSnapshot(id, pricing);
      assert.deepEqual([five.ttlLabel, five.ttlMinutes, five.leadMinutes, five.coldBp, five.clientKeepAlive], ["5m", 5, 0.75, 12500, false], id);
      assert.doesNotMatch(five.notes.join("\n"), /keep-alive/);
    }
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test("Claude transcript: every request start after a time, including each step of a tool loop", () => {
  const dir = join(root, "claude-starts");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "starts.jsonl");
  const usage = { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 };
  const reply = (requestId: string, at: string) => ({ type: "assistant", requestId, timestamp: at, message: { model: "claude-opus-5-5", usage } });
  writeFileSync(
    path,
    jsonl([
      { type: "user", timestamp: "2026-09-22T10:00:00.000Z", message: { role: "user", content: "before" } },
      reply("req_0", "2026-09-22T10:00:05.000Z"),
      { type: "user", timestamp: "2026-09-22T11:00:00.000Z", message: { role: "user", content: "prompt" } },
      reply("req_1", "2026-09-22T11:00:04.000Z"),
      reply("req_1", "2026-09-22T11:00:05.000Z"),
      { type: "user", timestamp: "2026-09-22T11:00:06.000Z", message: { role: "user", content: [{ type: "tool_result" }] } },
      reply("req_2", "2026-09-22T11:00:09.000Z"),
      { type: "user", timestamp: "2026-09-22T12:00:00.000Z", message: { role: "user", content: "not answered yet" } },
    ]),
  );
  const starts = requestStartsSince(path, new Date("2026-09-22T10:30:00.000Z")).map((d) => d.toISOString());
  assert.deepEqual(starts, ["2026-09-22T11:00:06.000Z", "2026-09-22T11:00:00.000Z"]);
});

test("Codex rollout: last token count, request start, plan type and compaction", () => {
  const threadId = "01a0c58c-e9e1-79e2-93fe-2be6006ef569";
  const cwd = "/work/project";
  const dir = join(root, "codex", "sessions", "2026", "09", "22");
  mkdirSync(dir, { recursive: true });
  const tokenCount = (at: string, input: number, cached: number) => ({
    type: "event_msg",
    timestamp: at,
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached }, model_context_window: 258400 },
      rate_limits: { plan_type: "prolite", primary: { used_percent: 12, window_minutes: 10080 } },
    },
  });
  writeFileSync(
    join(dir, `rollout-2026-09-22T10-00-00-${threadId}.jsonl`),
    jsonl([
      { type: "session_meta", timestamp: "2026-09-22T10:00:00.000Z", payload: { id: threadId, cwd } },
      { type: "turn_context", timestamp: "2026-09-22T10:00:01.000Z", payload: { model: "gpt-6-astra" } },
      { type: "response_item", timestamp: "2026-09-22T10:00:02.000Z", payload: { type: "message", role: "user" } },
      tokenCount("2026-09-22T10:00:30.000Z", 50000, 0),
      { type: "response_item", timestamp: "2026-09-22T10:05:00.000Z", payload: { type: "function_call_output" } },
      { type: "response_item", timestamp: "2026-09-22T10:05:20.000Z", payload: { type: "message", role: "assistant" } },
      tokenCount("2026-09-22T10:05:40.000Z", 52000, 49000),
      { type: "compacted", timestamp: "2026-09-22T10:06:00.000Z", payload: {} },
    ]),
  );
  process.env.CODEX_HOME = join(root, "codex");
  const path = findRollout(threadId);
  assert.ok(path);
  const state = readCodexThread(path);
  assert.equal(state.model, "gpt-6-astra");
  assert.equal(state.contextTokens, 52000);
  assert.equal(state.planType, "prolite");
  assert.equal(state.lastRequestStart.toISOString(), "2026-09-22T10:05:00.000Z");
  assert.equal(state.compactedSinceLastRequest, true);
});

test("Codex snapshot: TTL from the price table, estimated for models it has none for", () => {
  const home = join(root, "codex-ttl");
  const dir = join(home, "sessions", "2026", "09", "30");
  mkdirSync(dir, { recursive: true });
  const rollout = (threadId: string, model: string) =>
    writeFileSync(
      join(dir, `rollout-2026-09-30T10-00-00-${threadId}.jsonl`),
      jsonl([
        { type: "session_meta", timestamp: "2026-09-30T10:00:00.000Z", payload: { id: threadId, cwd: "/work" } },
        { type: "turn_context", timestamp: "2026-09-30T10:00:01.000Z", payload: { model } },
        { type: "response_item", timestamp: "2026-09-30T10:00:02.000Z", payload: { type: "message", role: "user" } },
        {
          type: "event_msg",
          timestamp: "2026-09-30T10:00:30.000Z",
          payload: { type: "token_count", info: { last_token_usage: { input_tokens: 50000, cached_input_tokens: 0 } }, rate_limits: { plan_type: "prolite" } },
        },
      ]),
    );
  rollout("01a0f400-0000-7000-8000-000000000001", "gpt-6.1-sol");
  rollout("01a0f400-0000-7000-8000-000000000002", "gpt-5.5");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const pricing = { table: BUNDLED_PRICING, source: "bundled" as const };
    const sol = codexSnapshot("01a0f400-0000-7000-8000-000000000001", pricing);
    assert.equal(sol.ttlMinutes, 30);
    assert.equal(sol.ttlLabel, "30 min");
    assert.equal(sol.overheadScaled, 250 * 10000 + 20 * 50000);
    const older = codexSnapshot("01a0f400-0000-7000-8000-000000000002", pricing);
    assert.equal(older.ttlMinutes, 30);
    assert.equal(older.ttlLabel, "30 min (estimated)");
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});
