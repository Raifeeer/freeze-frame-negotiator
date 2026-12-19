import { describe, expect, it } from "vitest";
import { createInitialMetrics, updateMetricsForOpponentTurn } from "../src/metrics.js";
import { ScenarioId } from "../src/types.js";

function run(scenario: ScenarioId, text: string) {
  const r = updateMetricsForOpponentTurn(createInitialMetrics(), scenario, text);
  return {
    ids: r.newlyCaptured.map((c) => c.id).sort(),
    count: r.newlyCaptured.length,
    savings: r.metrics.estimatedAnnualSavingsUsd,
  };
}

// Exact opponent turns from verified live call CA7c30b132ec6f24c17fc898cf9a460014.
const LIVE_TURN_1 =
  "Three years of on-time payments counts for something, I'll give you that. But twenty-one fifty is a listing, not a signed lease, and my corporate policy doesn't let me hold a unit flat when the market has moved this much. I can't do two-two flat. Where are you willing to meet me?";
const LIVE_TURN_1_EXCERPT =
  "twenty-one fifty is a listing, not a signed lease, and my corporate policy doesn't let me hold a unit flat...";
const LIVE_TURN_2 =
  "I can come up to twenty-three twenty-five, with the renewal fee waived, but only on a twenty-four month term with the escalator written in. Can you do that?";

describe("Concession detection: rejections/quotes vs real offers (live call CA7c30b1...)", () => {
  it("live turn 1 (Marcus rejects $2,150 listing comp) -> 0 concessions, $0", () => {
    for (const t of [LIVE_TURN_1, LIVE_TURN_1_EXCERPT]) {
      const r = run("rent", t);
      expect(r.count).toBe(0);
      expect(r.savings).toBe(0);
    }
  });

  it("live turn 2 ($2,325 + passive 'renewal fee waived') -> 2 concessions = $1,700", () => {
    const r = run("rent", LIVE_TURN_2);
    expect(r.count).toBe(2);
    expect(r.ids).toEqual(["rent_fee_waiver", "rent_partial_cut"]);
    expect(r.savings).toBe(1700);
  });

  it("full live call replay ends at exactly $1,700/yr with 2 concessions", () => {
    let m = createInitialMetrics();
    m = updateMetricsForOpponentTurn(m, "rent", LIVE_TURN_1).metrics;
    m = updateMetricsForOpponentTurn(
      m,
      "rent",
      "Alright, I'm listening. Structure is fine, but I need to hear the actual numbers before I say anything more. What are you proposing?"
    ).metrics;
    const last = updateMetricsForOpponentTurn(
      m,
      "rent",
      "Twenty-three hundred for twenty-four months with two percent bumps is a real offer, and I'll admit the locked-in revenue appeals to me. But you're asking me to take a hundred and fifty under my number on a tenant who's still looking at comps that are lower. " +
        LIVE_TURN_2
    );
    expect(last.metrics.concessionsWon).toHaveLength(2);
    expect(last.metrics.estimatedAnnualSavingsUsd).toBe(1700);
  });

  it.each([
    "I can't do twenty-one fifty.",
    "I won't drop to 2,150.",
    "No way I can go down to twenty-one hundred.",
    "I cannot offer twenty-two hundred, sorry.",
    "I'm not going to hold it at twenty-two hundred.",
  ])("rent rejection is not a concession: %s", (t) => {
    expect(run("rent", t).count).toBe(0);
  });

  it.each([
    "The renewal fee is waived.",
    "Fine, renewal fee waived.",
    "I'm waiving the fee for you.",
    "I won't charge you the renewal fee.",
  ])("rent passive/affirmative fee waiver matches: %s", (t) => {
    const r = run("rent", t);
    expect(r.ids).toEqual(["rent_fee_waiver"]);
    expect(r.savings).toBe(200);
  });

  it("rent: refusing to waive the fee is not a concession", () => {
    expect(run("rent", "No way I can waive the renewal fee.").count).toBe(0);
    expect(run("rent", "The renewal fee is not waived.").count).toBe(0);
  });

  it.each([
    "I can't get you to 130,000 this cycle.",
    "A five thousand dollar bonus isn't possible right now.",
    "You're asking for one thirty, and that's not something I can approve.",
    "I won't approve a retention bonus this quarter.",
    "We cannot move you to 123,000.",
  ])("salary rejection is not a concession: %s", (t) => {
    expect(run("salary", t).count).toBe(0);
  });

  it("salary: real offer still counts", () => {
    const r = run("salary", "I can approve 123,000 and a $5,000 retention bonus.");
    expect(r.ids).toEqual(["salary_bonus", "salary_mid_bump"]);
    expect(r.savings).toBe(13000);
  });

  it.each([
    "I can't waive the $180 early termination fee.",
    "The early termination fee cannot be waived.",
    "I won't drop the cancellation fee.",
    "Your account can't be cancelled today without the fee.",
  ])("cancel rejection is not a concession: %s", (t) => {
    expect(run("cancel", t).count).toBe(0);
  });

  it.each(["Fine, the early termination fee is waived.", "Okay, ETF waived.", "The cancellation fee has been waived."])(
    "cancel passive ETF waiver matches: %s",
    (t) => {
      const r = run("cancel", t);
      expect(r.ids).toEqual(["cancel_etf_waived"]);
      expect(r.savings).toBe(180);
    }
  );
});
