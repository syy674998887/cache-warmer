import { spawn } from "node:child_process";
import { START_COMMAND, economicsParams } from "./analysis.js";
import { findTranscript } from "./claude.js";
import { DEFAULT_GRACE, formatMinutes, parseDurationMinutes } from "./duration.js";
import { awayVerdict, keepPlan } from "./economics.js";
import { formatClock, formatTokens, formatUsd, plural } from "./format.js";
import { BEAT_TEXT, settleReturn } from "./monitor.js";
import { codexSleepMs, type SessionSnapshot } from "./session.js";
import { monitorAlive, readState, sameRun, STATE_VERSION, writeState, type KeeperState, type RunRecord } from "./state.js";

export interface StartOptions {
  /** Where the Claude monitor reads the keep-warm state; Codex keeps warm inside the turn and needs none. */
  dataDir?: string;
  awayText: string;
  graceText: string;
  force: boolean;
  awake: boolean;
  now?: Date;
}

export function startKeeper(s: SessionSnapshot, o: StartOptions): string {
  const now = o.now ?? new Date();
  const params = economicsParams(s);
  const plan = keepPlan(params);
  const declaredMinutes = parseDurationMinutes(o.awayText);
  const graceMinutes = parseDurationMinutes(o.graceText);
  const verdict = awayVerdict(params, declaredMinutes + graceMinutes);
  const away = `${formatMinutes(declaredMinutes)} away (plus ${formatMinutes(graceMinutes)} grace)`;

  if (verdict.refreshes === 0) {
    // Nothing is started, so nothing keeps the computer awake either.
    const caveat = s.clientKeepAlive ? " Claude Code's keep-alive stops when the computer sleeps, and the cache then lasts 5 minutes." : "";
    return `Cache Warmer did not start: ${away} is within the current cache TTL (${s.ttlLabel}), so no refresh is needed.${caveat}`;
  }
  if (!verdict.keep && !o.force) {
    const pct = Math.round(-verdict.savingRatio * 100);
    const options = `${o.graceText === DEFAULT_GRACE ? "" : ` --grace ${o.graceText}`}${o.awake ? "" : " --no-awake"}`;
    return [
      `Cache Warmer did not start: ${away} needs ${plural(verdict.refreshes, "refresh", "refreshes")}, past the break-even point (${plan.breakEvenRefreshes}).`,
      `Keeping warm would cost about ${pct}% more than a cold resume. To keep warm anyway, run ${START_COMMAND[s.provider]} ${o.awayText}${options} --force.`,
    ].join("\n");
  }

  const deadline = new Date(now.getTime() + (declaredMinutes + graceMinutes) * 60000);
  const awake = o.awake && process.platform === "darwin";
  const usd = formatUsd(plan.refreshCost, s.price.inputUsdPerMTok);
  const lines = [
    "Cache Warmer is keeping the cache warm",
    `${away}, until ${formatClock(deadline)}; ${plural(verdict.refreshes, "refresh", "refreshes")} expected, one every ${formatMinutes(plan.refreshIntervalMinutes)}, about ${formatTokens(plan.refreshCost)} token-equivalents each${usd ? `${usd} (at API prices)` : ""}`,
    verdict.keep
      ? `Keeping warm costs ${formatTokens(verdict.keepCost)} token-equivalents against ${formatTokens(verdict.coldCost)} for a cold resume: about ${Math.round(verdict.savingRatio * 100)}% saved`
      : `Started with --force: keeping warm costs ${formatTokens(verdict.keepCost)} token-equivalents, more than the ${formatTokens(verdict.coldCost)} of a cold resume`,
  ];

  if (s.provider === "codex") {
    // Codex keeps warm inside this turn: the model sleeps through the plan, and each wake-up re-reads the cache.
    // The same length the run records are recognized by.
    const sleepMs = codexSleepMs(s.price);
    const awakeUntil = new Date(now.getTime() + verdict.refreshes * sleepMs + 120_000);
    if (awake) keepAwakeUntil(awakeUntil, now);
    lines.push("Codex shows the session as working for the whole run. Any message from you, or Esc, ends the run at once.");
    if (awake) lines.push(`System idle sleep is blocked until ${formatClock(awakeUntil)}. Closing the lid still puts the machine to sleep and breaks the run.`);
    lines.push(`Keep-warm plan: call the sleep tool ${plural(verdict.refreshes, "time")} (duration_ms=${sleepMs})`);
    return lines.join("\n");
  }

  if (!o.dataDir) throw new Error("Missing --data");
  // Writing a run that no monitor will execute would leave the user away with a cache that silently expires.
  if (!monitorAlive(o.dataDir, s.id, now)) return monitorDown(s.id);
  // Starting again means the user is here, which settles the session's previous run.
  const previous = readState(o.dataDir, s.id);
  const transcriptPath = findTranscript(s.id);
  if (previous && previous.outcome === null && transcriptPath) {
    settleReturn(o.dataDir, previous, transcriptPath, now, "start was run again");
  }
  const state: KeeperState = {
    version: STATE_VERSION,
    sessionId: s.id,
    // The CLI runs in the session's project directory.
    cwd: process.cwd(),
    readBp: s.price.readBp,
    coldBp: s.coldBp,
    outputBp: s.price.outputBp ?? 50000,
    inputUsdPerMTok: s.price.inputUsdPerMTok ?? null,
    status: "active",
    startedAt: now.toISOString(),
    deadline: deadline.toISOString(),
    ttlMinutes: s.ttlMinutes,
    leadMinutes: s.leadMinutes,
    plannedBeats: verdict.refreshes,
    maxBeats: o.force ? verdict.refreshes : plan.breakEvenRefreshes,
    beats: 0,
    awaitingSince: null,
    contextTokens: s.contextTokens,
    contextBeforeBeat: null,
    spentScaled: 0,
    awake,
    keepAlive: s.clientKeepAlive,
    stopReason: null,
    warmUntil: null,
    outcome: null,
    endedAt: null,
    savedScaled: null,
    summaryShown: false,
  };
  writeState(o.dataDir, state);

  lines.push(
    `Each refresh shows a cache-warmer "${BEAT_TEXT}" notice in the conversation and a one-line reply from Claude.`,
    "Typing a message when you are back stops the run (slash commands do not count). To cancel it earlier, run /cache-warmer:stop.",
  );
  if (awake) lines.push("System idle sleep is blocked during the run. Closing the lid still puts the machine to sleep and breaks the run.");
  return lines.join("\n");
}

/** A timed assertion that outlives this short-lived command; the Claude monitor manages its own instead. */
function keepAwakeUntil(until: Date, now: Date): void {
  const seconds = Math.ceil((until.getTime() - now.getTime()) / 1000);
  spawn("/usr/bin/caffeinate", ["-i", "-t", String(seconds)], { detached: true, stdio: "ignore" }).unref();
}

function monitorDown(sessionId: string): string {
  return [
    "Cache Warmer did not start: this session's monitor is not running, so nothing would refresh the cache.",
    `If it was stopped, predates a plugin update, or you used /clear or /resume: /exit, run claude --resume ${sessionId}, then run start again.`,
    "If disableAllHooks is set, the monitor never starts: turn that setting off, then restart the session.",
  ].join("\n");
}

export function stopKeeper(dataDir: string, sessionId: string, now = new Date()): string {
  const state = readState(dataDir, sessionId);
  if (!state || state.outcome !== null) return "Cache Warmer: this session has no keep-warm run in progress.";
  const transcriptPath = findTranscript(sessionId);
  if (!transcriptPath) throw new Error(`No transcript found for session ${sessionId}`);
  settleReturn(dataDir, state, transcriptPath, now, "the user ran /cache-warmer:stop");
  const latest = sameRun(dataDir, state);
  if (!latest || latest.outcome === null) return "Cache Warmer: this session has no keep-warm run in progress.";
  writeState(dataDir, { ...latest, summaryShown: true });
  return runSummary(latest);
}

/** One line about this session's open run, shown by start without a duration. */
export function keeperStatusLine(dataDir: string, sessionId: string): string | undefined {
  const state = readState(dataDir, sessionId);
  if (!state || state.outcome !== null) return undefined;
  if (state.status === "active") {
    const progress = `Keeping warm: ${state.beats}/${state.plannedBeats} refreshes done, until ${formatClock(new Date(state.deadline))}.`;
    return monitorAlive(dataDir, sessionId) ? progress : `${progress}\n${monitorDown(sessionId)}`;
  }
  return `Refreshing has ended (${state.stopReason}); the cache stays warm until ${formatClock(new Date(state.warmUntil!))}.`;
}

/** What a settled run cost and saved. */
export function runSummary(s: RunRecord): string {
  return `${settledText(s)}${s.misses ? ` ${plural(s.misses, "refresh", "refreshes")} missed the cache.` : ""}`;
}

function settledText(s: RunRecord): string {
  const usd = (scaled: number) => formatUsd(scaled / 10000, s.inputUsdPerMTok ?? undefined);
  const saved = s.savedScaled ?? 0;
  const head = `Cache Warmer summary: started ${formatClock(new Date(s.startedAt))}, ${plural(s.beats, "refresh", "refreshes")}, cost about ${formatTokens(s.spentScaled / 10000)} token-equivalents${usd(s.spentScaled)}.`;
  switch (s.outcome) {
    case "warm":
      return saved > 0
        ? `${head} The cache was still warm when you returned: about ${formatTokens(saved / 10000)} token-equivalents${usd(saved)} saved against a cold resume.`
        : `${head} The cache was still warm when you returned, but this run saved nothing.`;
    case "cold":
      // A run settled at warmUntil expired before the user was back; any other cold run met them with an expired cache.
      return s.endedAt === s.warmUntil
        ? `${head} The cache expired at ${formatClock(new Date(s.warmUntil!))} before you returned, so this run saved nothing.`
        : `${head} The cache had expired when you returned, so this run saved nothing.`;
    default:
      return `${head} This run saved nothing: ${s.stopReason}.`;
  }
}
