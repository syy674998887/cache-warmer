import { findTranscript, readClaudeSession } from "./claude.js";
import { findRollout, readCodexThread } from "./codex.js";
import { coldResumeBp, lookupModel, type Billing, type ModelPrice, type Pricing } from "./pricing.js";

export type ProviderName = "claude" | "codex";

/** What the economics need to know about one session, whichever CLI it came from. */
export interface SessionSnapshot {
  provider: ProviderName;
  id: string;
  modelId: string;
  price: ModelPrice;
  ttlLabel: string;
  ttlMinutes: number;
  /** How long before expiry a refresh fires. */
  leadMinutes: number;
  contextTokens: number;
  lastRequestStart: Date;
  coldBp: number;
  /** Extra cost of one refresh turn beyond reading the context, in tokens x basis points. */
  overheadScaled: number;
  /** Claude Code's own keep-alive holds the cache: it lasts only while the client runs and the computer is awake. */
  clientKeepAlive?: boolean;
  notes: string[];
}

// Measured on 2026-10-01. Claude Code (Opus 5.5, pause-and-wait beat): after the first, each keep-alive turn wrote
// 297-546 new tokens; output was 153-253 tokens on the first turn and 6-74 after. Measured on 2026-09-30. Codex
// (gpt-6-astra, sleep-tool loop): each wake-up left 180-270 tokens uncached, because cached counts advance in
// 128-token steps, and produced about 20 output tokens.
const REFRESH_OVERHEAD: Record<ProviderName, { tailTokens: number; outputTokens: number }> = {
  claude: { tailTokens: 400, outputTokens: 50 },
  codex: { tailTokens: 250, outputTokens: 20 },
};

/** The new tail is billed like uncached content (the cold-resume rate); output at the model's output price. */
function refreshOverheadScaled(provider: ProviderName, price: ModelPrice, coldBp: number): number {
  const { tailTokens, outputTokens } = REFRESH_OVERHEAD[provider];
  return tailTokens * coldBp + outputTokens * (price.outputBp ?? 50000);
}

/** For models the price table gives no documented minimum; OpenAI says GPT-5.5 entries typically last about 30 minutes. */
const CODEX_FALLBACK_TTL_MINUTES = 30;
const CODEX_LEAD_MINUTES = 5;

export function codexTtlMinutes(price: ModelPrice): number {
  return price.ttlMinutes ?? CODEX_FALLBACK_TTL_MINUTES;
}

/** How long the model sleeps between refreshes in the Codex keep-warm plan. */
export function codexSleepMs(price: ModelPrice): number {
  return (codexTtlMinutes(price) - CODEX_LEAD_MINUTES) * 60_000;
}

/**
 * How long Claude Code's own cache keep-alive goes on after the last activity. Where Anthropic has switched it on for
 * an account, the server records cache writes at the 5-minute rate and the client renews the cache every 30 seconds
 * without a model turn. The window is a server setting that the transcript does not record: 60 minutes is Claude
 * Code's default and the only value reported so far.
 */
const KEEP_ALIVE_WINDOW_MINUTES = 60;

export function claudeSnapshot(sessionId: string, pricing: Pricing): SessionSnapshot {
  const path = findTranscript(sessionId);
  if (!path) throw new Error(`No transcript found for session ${sessionId}`);
  const state = readClaudeSession(path);
  const price = lookupModel(state.model, pricing.table);
  const notes: string[] = [];
  if (!state.ttl) notes.push("No cache write found in the transcript; assuming a 5-minute TTL.");
  const tier = state.ttl ?? "5m";
  // A request that asks for the keep-alive is written at the 5-minute rate; a 1-hour write means it was not applied.
  const keptAlive = state.keepAlive && state.ttl === "5m";
  // A refresh is a request like any other, so it starts the window again: the timing is that of the 1h tier.
  const hourLong = keptAlive || tier === "1h";
  const coldBp = coldResumeBp(price, tier, "api");
  if (keptAlive) {
    notes.push(
      `Claude Code's own cache keep-alive is on for this session: cache writes are billed at the 5-minute rate, and the cache lasts about ${KEEP_ALIVE_WINDOW_MINUTES} minutes after the last activity (Claude Code's default) while Claude Code is running and the computer is awake.`,
    );
  }
  if (price.estimated) notes.push(`${state.model} is not in the price table; using its family's default rates, with no dollar amounts.`);
  notes.push("Dollar amounts are at API prices; on a subscription the saving is quota and waiting time.");
  notes.push(pricingNote(pricing));
  return {
    provider: "claude",
    id: sessionId,
    modelId: state.model,
    price,
    ttlLabel: keptAlive ? "1h (keep-alive)" : tier,
    ttlMinutes: keptAlive ? KEEP_ALIVE_WINDOW_MINUTES : tier === "1h" ? 60 : 5,
    // On the 1h tier Claude Code may compact a long conversation left idle for about 54 minutes; a refresh has to come first.
    leadMinutes: hourLong ? 10 : 0.75,
    contextTokens: state.contextTokens,
    lastRequestStart: state.lastRequestStart,
    coldBp,
    overheadScaled: refreshOverheadScaled("claude", price, coldBp),
    clientKeepAlive: keptAlive,
    notes,
  };
}

export function codexSnapshot(threadId: string, pricing: Pricing): SessionSnapshot {
  const path = findRollout(threadId);
  if (!path) throw new Error(`No rollout found for thread ${threadId}`);
  const state = readCodexThread(path);
  const price = lookupModel(state.model, pricing.table);
  const billing: Billing = state.planType ? "codex-credits" : "api";
  const coldBp = coldResumeBp(price, "5m", billing);
  const ttlMinutes = codexTtlMinutes(price);
  const notes: string[] = [];
  notes.push(
    price.ttlMinutes
      ? `Per the OpenAI API docs, ${state.model} keeps its cache for at least ${ttlMinutes} minutes after the last use; the same rule is assumed for a ChatGPT sign-in.`
      : `OpenAI documents no minimum cache lifetime for ${state.model}; assuming ${ttlMinutes} minutes.`,
  );
  if (state.compactedSinceLastRequest) notes.push("The conversation was compacted after the last request, so the cached prefix is no longer valid.");
  if (price.estimated) notes.push(`${state.model} is not in the price table; using its family's default rates, with no dollar amounts.`);
  notes.push(
    billing === "codex-credits"
      ? "Priced by Codex credit rules (no separate cache-write charge). Dollar amounts are at API prices, not what you are charged."
      : "Priced at OpenAI API rates.",
  );
  notes.push(pricingNote(pricing));
  return {
    provider: "codex",
    id: threadId,
    modelId: state.model,
    price,
    ttlLabel: `${ttlMinutes} min${price.ttlMinutes ? "" : " (estimated)"}`,
    ttlMinutes,
    leadMinutes: CODEX_LEAD_MINUTES,
    contextTokens: state.contextTokens,
    lastRequestStart: state.lastRequestStart,
    coldBp,
    overheadScaled: refreshOverheadScaled("codex", price, coldBp),
    notes,
  };
}

function pricingNote(pricing: Pricing): string {
  return `Price table dated ${pricing.table.asOf} (${pricing.source === "remote" ? "updated from the repository" : "bundled with the plugin"}).`;
}
