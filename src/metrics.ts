import { SCENARIOS } from "./scenarios.js";
import { Concession, NegotiationMetrics, ScenarioId, Scorecard } from "./types.js";
import { numberToWords } from "./speech.js";
import { hasAffirmativeMatch } from "./concessionContext.js";

export function createInitialMetrics(): NegotiationMetrics {
  return {
    leverageScore: 45,
    estimatedAnnualSavingsUsd: 0,
    concessionsWon: [],
    freezeCount: 0,
    interruptCount: 0,
    callerTurns: 0,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

const STRONG_CALLER_PATTERNS: Array<{ pattern: RegExp; delta: number; label: string }> = [
  {
    pattern: /\$\s?\d+|\b\d{2,3},?\d{3}\b|\b(twenty[- ]one|twenty[- ]two|one thirty|130k|125k|ninety[- ]nine)\b/i,
    delta: 7,
    label: "Anchored with concrete number",
  },
  {
    pattern: /\b(comp|comps|market|offer|competitor|another|walk away|move out|switch|alternative|batna)\b/i,
    delta: 8,
    label: "Cited credible alternative (BATNA)",
  },
  {
    pattern: /\b(history|on time|loyalty|delivered|revenue|impact|vacancy|turnover|cost you|months)\b/i,
    delta: 6,
    label: "Framed opponent's cost of losing you",
  },
  {
    pattern: /\b(supervisor|manager|confirmation|in writing|effective today|do not consent|fcc|record)\b/i,
    delta: 7,
    label: "Escalated with firm boundary",
  },
  {
    pattern: /\b(no thanks|not acceptable|won't sign|cannot accept|dealbreaker|firm on)\b/i,
    delta: 5,
    label: "Held firm against pushback",
  },
];

const WEAK_CALLER_PATTERNS: Array<{ pattern: RegExp; delta: number; label: string }> = [
  {
    pattern: /\b(sorry|i guess|whatever you think|maybe|if possible|no worries|okay fine)\b/i,
    delta: -6,
    label: "Softened stance / ceded ground",
  },
  {
    pattern: /\b(i'll just pay|i'll sign|never mind|forget it)\b/i,
    delta: -12,
    label: "Conceded to opponent's terms",
  },
];

export function updateMetricsForCallerTurn(
  metrics: NegotiationMetrics,
  utterance: string
): NegotiationMetrics {
  let delta = 0;
  let lastTacticDetected = metrics.lastTacticDetected;

  for (const rule of STRONG_CALLER_PATTERNS) {
    if (rule.pattern.test(utterance)) {
      delta += rule.delta;
      lastTacticDetected = rule.label;
    }
  }

  for (const rule of WEAK_CALLER_PATTERNS) {
    if (rule.pattern.test(utterance)) {
      delta += rule.delta;
      lastTacticDetected = rule.label;
    }
  }

  // Cap single-turn swing so leverage moves organically
  const boundedDelta = Math.max(-12, Math.min(14, delta));

  return {
    ...metrics,
    callerTurns: metrics.callerTurns + 1,
    leverageScore: clamp(metrics.leverageScore + boundedDelta, 5, 100),
    lastTacticDetected,
  };
}

export function updateMetricsForInterrupt(metrics: NegotiationMetrics): NegotiationMetrics {
  const interruptCount = metrics.interruptCount + 1;
  // First 3 tactical interruptions show assertiveness; excessive interrupting slightly hurts rapport
  const delta = interruptCount <= 3 ? 4 : -2;
  return {
    ...metrics,
    interruptCount,
    leverageScore: clamp(metrics.leverageScore + delta, 5, 100),
    lastTacticDetected:
      interruptCount <= 3 ? "Tactical interruption (seized floor)" : "Over-interrupted opponent",
  };
}

export function updateMetricsForFreeze(metrics: NegotiationMetrics): NegotiationMetrics {
  return {
    ...metrics,
    freezeCount: metrics.freezeCount + 1,
    lastTacticDetected: "Summoned Freeze-Frame Tactical Coach",
  };
}

export function updateMetricsForOpponentTurn(
  metrics: NegotiationMetrics,
  scenarioId: ScenarioId,
  opponentText: string
): { metrics: NegotiationMetrics; newlyCaptured: Concession[] } {
  const scenario = SCENARIOS[scenarioId];
  const existingIds = new Set(metrics.concessionsWon.map((c) => c.id));
  const newlyCaptured: Concession[] = [];

  for (const rule of scenario.concessionRules) {
    if (!existingIds.has(rule.id) && hasAffirmativeMatch(rule.opponentPattern, opponentText, rule.id)) {
      newlyCaptured.push({
        id: rule.id,
        label: rule.label,
        annualUsdValue: rule.annualUsdValue,
        capturedAt: new Date().toISOString(),
      });
    }
  }

  if (newlyCaptured.length === 0) {
    return { metrics, newlyCaptured };
  }

  const concessionsWon = [...metrics.concessionsWon, ...newlyCaptured];
  const estimatedAnnualSavingsUsd = calculateEffectiveSavings(scenarioId, concessionsWon);
  const leverageBoost = newlyCaptured.length * 8;

  return {
    metrics: {
      ...metrics,
      concessionsWon,
      estimatedAnnualSavingsUsd,
      leverageScore: clamp(metrics.leverageScore + leverageBoost, 5, 100),
      lastTacticDetected: `Won concession: ${newlyCaptured[0].label}`,
    },
    newlyCaptured,
  };
}

/**
 * Prevents double-counting mutually exclusive tiers (e.g., partial rent cut + flat renewal)
 * while still summing additive items (like waived fees + rent reduction).
 */
export function calculateEffectiveSavings(
  scenarioId: ScenarioId,
  concessions: Concession[]
): number {
  const byId = new Map(concessions.map((c) => [c.id, c.annualUsdValue]));

  if (scenarioId === "rent") {
    const baseRentSaving = Math.max(
      byId.get("rent_partial_cut") ?? 0,
      byId.get("rent_flat_renewal") ?? 0,
      byId.get("rent_discount") ?? 0
    );
    const feeSaving = byId.get("rent_fee_waiver") ?? 0;
    return baseRentSaving + feeSaving;
  }

  if (scenarioId === "salary") {
    const baseRaise = Math.max(
      byId.get("salary_mid_bump") ?? 0,
      byId.get("salary_top_band") ?? 0
    );
    const bonus = byId.get("salary_bonus") ?? 0;
    return baseRaise + bonus;
  }

  // cancel
  const planSaving = Math.max(
    byId.get("cancel_discount") ?? 0,
    byId.get("cancel_completed") ?? 0
  );
  const etfSaving = byId.get("cancel_etf_waived") ?? 0;
  return planSaving + etfSaving;
}

export function buildScorecard(
  callSid: string,
  scenarioId: ScenarioId | null,
  metrics: NegotiationMetrics
): Scorecard {
  const scenarioTitle = scenarioId ? SCENARIOS[scenarioId].title : "General Negotiation";
  const savings = metrics.estimatedAnnualSavingsUsd;

  let topTakeaway = "Anchor early with a specific number and let silence do the heavy lifting.";
  if (metrics.concessionsWon.length > 0 && metrics.leverageScore >= 75) {
    topTakeaway =
      "Strong control of the frame: you held your boundary, used concrete leverage, and converted pushback into real dollars.";
  } else if (metrics.freezeCount > 0 && savings > 0) {
    topTakeaway =
      "Smart use of Freeze-Frame Coach: pausing before conceding turned the opponent's objection into a measurable win.";
  } else if (metrics.interruptCount > 3) {
    topTakeaway =
      "Good energy, but let the opponent finish their concession signals before stepping in—silence wins extra dollars.";
  } else if (savings === 0) {
    topTakeaway =
      "Next round, press 0 right after their first pushback and counter with a specific dollar anchor plus a walk-away alternative.";
  }

  const concessionCount = metrics.concessionsWon.length;
  // Spoken words so TTS never reads "3,200" as "three two hundred".
  const savingsFormatted = numberToWords(savings);
  const summaryText =
    `Debrief complete for ${scenarioTitle}. ` +
    `Your final leverage score is ${metrics.leverageScore} out of 100. ` +
    (concessionCount > 0
      ? `You captured ${concessionCount} concession${concessionCount === 1 ? "" : "s"} worth an estimated ${savingsFormatted} dollars per year. `
      : `You did not lock in a dollar concession yet, so estimated annual savings are zero dollars. `) +
    `You used Freeze-Frame Coach ${metrics.freezeCount} time${metrics.freezeCount === 1 ? "" : "s"}. ` +
    `Top takeaway: ${topTakeaway}`;

  return {
    callSid,
    scenarioId,
    scenarioTitle,
    leverageScore: metrics.leverageScore,
    estimatedAnnualSavingsUsd: savings,
    concessionsWon: metrics.concessionsWon,
    freezeCount: metrics.freezeCount,
    interruptCount: metrics.interruptCount,
    topTakeaway,
    summaryText,
    completedAt: new Date().toISOString(),
  };
}
