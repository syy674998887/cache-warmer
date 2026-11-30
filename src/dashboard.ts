import { basename } from "node:path";
import { START_COMMAND } from "./analysis.js";
import { findTranscript, requestStartsSince, userReturnedAt } from "./claude.js";
import { allKeepWarmRuns, settleCodexRun } from "./codex-runs.js";
import { formatClock, formatDate, formatDollars, formatTokens, plural } from "./format.js";
import { settleReturn } from "./monitor.js";
import type { PricingTable } from "./pricing.js";
import { effectiveExpiry, finishRun, monitorAlive, openStates, readHistory, stopState, type KeeperState, type RunRecord } from "./state.js";

const RECENT_RUNS = 10;

const where = (s: Pick<RunRecord, "cwd">) => basename(s.cwd);
const mine = (s: Pick<RunRecord, "sessionId">, sessionId: string | undefined) => (s.sessionId === sessionId ? " (this session)" : "");

/** Every settled keep-warm run: what it cost, what it saved, and the runs still open. */
export function dashboard(dataDir: string, sessionId: string | undefined, now = new Date()): string {
  // Settled first, so that a run nobody else will settle shows up in the totals of this very output.
  const open = openStates(dataDir).filter((s) => monitorAlive(dataDir, s.sessionId, now) || !settleOrphan(dataDir, s, now));
  const openLines = open.map((s) => {
    const lost = monitorAlive(dataDir, s.sessionId, now) ? "" : " (monitor lost)";
    return s.status === "active"
      ? `In progress · ${where(s)} · ${s.beats}/${s.plannedBeats} refreshes done, until ${formatClock(new Date(s.deadline))}${lost}${mine(s, sessionId)}`
      : `Waiting for you · ${where(s)} · ${plural(s.beats, "refresh", "refreshes")} done, cache warm until ${formatClock(new Date(s.warmUntil!))}${lost}${mine(s, sessionId)}`;
  });
  return renderRuns(readHistory(dataDir), openLines, sessionId, START_COMMAND.claude);
}

/** The same report for Codex, worked out from the rollouts on each call: they are the only record of its runs. */
export function codexDashboard(table: PricingTable, threadId: string | undefined, now = new Date()): string {
  const runs = allKeepWarmRuns(table)
    .map((run) => settleCodexRun(run, table, now))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const openLines = runs
    .filter((r) => r.outcome === null)
    .map((r) => `In progress · ${where(r)} · ${plural(r.beats, "refresh", "refreshes")} done, cache warm until ${formatClock(new Date(r.warmUntil!))}${mine(r, threadId)}`);
  return renderRuns(runs.filter((r) => r.outcome !== null), openLines, threadId, START_COMMAND.codex);
}

function renderRuns(runs: RunRecord[], openLines: string[], sessionId: string | undefined, startCommand: string): string {
  if (runs.length === 0 && openLines.length === 0) {
    return `Cache Warmer has no runs on record yet. Before you leave, run ${startCommand} to see whether keeping warm pays off.`;
  }
  const lines: string[] = [];
  const warm = runs.filter((r) => r.outcome === "warm").length;
  lines.push(`Cache Warmer runs · ${plural(runs.length, "run")}, ${warm} with the cache still warm on your return`);
  lines.push(
    `Total cost about ${formatTokens(sum(runs, (r) => r.spentScaled) / 10000)} token-equivalents${dollars(runs, (r) => r.spentScaled)}, ` +
      `net saving about ${formatTokens(sum(runs, (r) => r.savedScaled ?? 0) / 10000)} token-equivalents${dollars(runs, (r) => r.savedScaled ?? 0)}`,
  );
  lines.push(...openLines);

  if (runs.length > 0) {
    lines.push("", `Last ${plural(Math.min(runs.length, RECENT_RUNS), "run")}`);
    for (const r of runs.slice(-RECENT_RUNS).reverse()) {
      lines.push(`${formatDate(new Date(r.startedAt))} · ${where(r)} · ${plural(r.beats, "refresh", "refreshes")}, cost ${formatTokens(r.spentScaled / 10000)} · ${result(r)}${mine(r, sessionId)}`);
    }
  }
  lines.push("", "Note: Saving = the cold resume avoided on your return − the cache read − the cost of keeping warm; a negative number means it cost more. Amounts are token-equivalents: tokens at each model's base input price.");
  lines.push("Note: Dollar amounts are at API prices; on a subscription the saving is quota and waiting time.");
  return lines.join("\n");
}

/**
 * Settles a run whose monitor is gone, such as a session closed mid-run, which nothing else would ever settle:
 * by the user's return, or once its cache has expired. Returns whether it settled.
 */
function settleOrphan(dataDir: string, state: KeeperState, now: Date): boolean {
  const transcriptPath = findTranscript(state.sessionId);
  if (!transcriptPath) return false;
  const since = new Date(state.startedAt);
  const returnedAt = userReturnedAt(transcriptPath, since);
  if (returnedAt) return settleReturn(dataDir, state, transcriptPath, returnedAt) !== undefined;
  const expiry = effectiveExpiry(state, requestStartsSince(transcriptPath, since));
  // A run done refreshing is shown and archived with the expiry that later requests may have extended.
  if (state.status === "stopped") state.warmUntil = new Date(expiry).toISOString();
  if (now.getTime() < expiry) return false;
  // Still refreshing when the monitor went away: the run broke off. Done refreshing: the cache ran out unattended.
  const ended = state.status === "active" ? stopState(state, "the monitor is gone (the session may have been closed)") : state;
  return finishRun(dataDir, ended, state.status === "active" ? "failed" : "cold", new Date(expiry)) !== undefined;
}

function result(r: RunRecord): string {
  const missed = r.misses ? ` (${plural(r.misses, "refresh", "refreshes")} missed)` : "";
  const saved = r.savedScaled ?? 0;
  if (r.outcome === "warm") return `${saved > 0 ? `warm on return, saved ${formatTokens(saved / 10000)}` : "warm on return, nothing saved"}${missed}`;
  return `${r.outcome === "cold" ? "cache expired, nothing saved" : "stopped midway, nothing saved"}${missed}`;
}

function sum(runs: RunRecord[], pick: (r: RunRecord) => number): number {
  return runs.reduce((total, r) => total + pick(r), 0);
}

/** The amount in USD, with its sign, over the runs whose model has a price; token-equivalents of different models do not convert into one rate. */
function dollars(runs: RunRecord[], pick: (r: RunRecord) => number): string {
  const priced = runs.filter((r) => r.inputUsdPerMTok !== null);
  if (priced.length === 0) return "";
  return ` (${formatDollars(sum(priced, (r) => ((pick(r) / 10000) * r.inputUsdPerMTok!) / 1e6))} at API prices)`;
}
