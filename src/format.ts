import { formatMinutes } from "./duration.js";
import type { KeepPlan } from "./economics.js";

/** 8550 → "8,550", 26050 → "26k", 1240000 → "1.24M". */
export function formatTokens(value: number): string {
  const abs = Math.abs(value);
  // Each threshold is where the unit below would round up to a full 1000.
  if (abs >= 999_995_000) return `${trim((value / 1e9).toFixed(2))}B`;
  if (abs >= 999_500) return `${trim((value / 1e6).toFixed(2))}M`;
  if (abs >= 1e4) return `${Math.round(value / 1e3)}k`;
  // `|| 0` turns -0 into 0, which would print as "-0".
  return (Math.round(value) || 0).toLocaleString("en-US");
}

/** 1 → "1 refresh", 3 → "3 refreshes". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** 558163 → "558k". */
export function formatK(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : `${tokens}`;
}

/** 500 → "0.05×", 20000 → "2×". */
export function formatMultiplier(bp: number): string {
  return `${trim((bp / 10000).toFixed(3))}×`;
}

export function formatUsd(tokens: number, inputUsdPerMTok: number | undefined): string {
  return inputUsdPerMTok === undefined ? "" : ` ≈ ${formatDollars((tokens * inputUsdPerMTok) / 1e6)}`;
}

export function formatDollars(usd: number): string {
  const abs = Math.abs(usd);
  return `${usd < 0 ? "-" : ""}$${abs > 0 && abs < 0.01 ? abs.toFixed(4) : abs.toFixed(2)}`;
}

export function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** "10-01 00:49". */
export function formatDate(date: Date): string {
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${formatClock(date)}`;
}

function trim(fixed: string): string {
  return fixed.replace(/\.?0+$/, "");
}

export interface AnalysisView {
  modelLabel: string;
  modelId: string;
  ttlLabel: string;
  contextTokens: number;
  lastRequestStart: Date;
  expiresAt: Date;
  now: Date;
  readBp: number;
  coldBp: number;
  inputUsdPerMTok: number | undefined;
  plan: KeepPlan;
  /** The run in progress, or how to start one. */
  footer: string;
  notes: string[];
}

export function renderAnalysis(v: AnalysisView): string {
  const lines: string[] = [];
  const ctx = formatK(v.contextTokens);
  lines.push(`Cache Warmer · ${v.modelLabel} (${v.modelId}) · TTL ${v.ttlLabel} · context ${ctx}`);
  const remaining = (v.expiresAt.getTime() - v.now.getTime()) / 60000;
  const expiry =
    remaining > 0
      ? `cache expires ${formatClock(v.expiresAt)} (${formatMinutes(remaining)} left)`
      : `cache expired ${formatClock(v.expiresAt)} (${formatMinutes(-remaining)} ago)`;
  lines.push(`Last request ${formatClock(v.lastRequestStart)} · ${expiry}`);
  lines.push("");
  lines.push(
    `Each refresh  ${formatMultiplier(v.readBp)} × ${ctx} + about ${formatTokens(v.plan.overheadCost)} turn overhead = ${formatTokens(v.plan.refreshCost)} token-equivalents${formatUsd(v.plan.refreshCost, v.inputUsdPerMTok)}`,
  );
  lines.push(
    `Cold resume   ${formatMultiplier(v.coldBp)} × ${ctx} = ${formatTokens(v.plan.coldCost)} token-equivalents${formatUsd(v.plan.coldCost, v.inputUsdPerMTok)}`,
  );
  lines.push(
    `Break-even    up to ${plural(v.plan.breakEvenRefreshes, "refresh", "refreshes")}, one every ${formatMinutes(v.plan.refreshIntervalMinutes)}: worth it while time away plus grace stays within ${formatMinutes(Math.floor(v.plan.breakEvenMinutes))} from now`,
  );
  lines.push("", v.footer);

  if (v.notes.length > 0) {
    lines.push("");
    for (const note of v.notes) lines.push(`Note: ${note}`);
  }
  return lines.join("\n");
}
