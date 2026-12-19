import { describe, expect, it } from "vitest";
import {
  buildScorecard,
  createInitialMetrics,
  updateMetricsForCallerTurn,
  updateMetricsForFreeze,
  updateMetricsForInterrupt,
  updateMetricsForOpponentTurn,
} from "../src/metrics.js";

describe("Negotiation metrics & savings engine", () => {
  it("increases leverage on strong anchors/BATNA and decreases on weak concessions", () => {
    let m = createInitialMetrics();
    expect(m.leverageScore).toBe(45);

    m = updateMetricsForCallerTurn(
      m,
      "Comparable units on this block are $2,150 and one month of vacancy costs you $2,200."
    );
    expect(m.leverageScore).toBeGreaterThan(55);
    expect(m.callerTurns).toBe(1);

    const weakened = updateMetricsForCallerTurn(m, "Sorry, I guess I'll just pay whatever you think.");
    expect(weakened.leverageScore).toBeLessThan(m.leverageScore);
  });

  it("tracks concessions without double-counting mutually exclusive rent tiers", () => {
    let m = createInitialMetrics();

    // Opponent first offers partial cut ($1,500/yr)
    const step1 = updateMetricsForOpponentTurn(
      m,
      "rent",
      "I can meet halfway at 2,325 dollars a month."
    );
    expect(step1.newlyCaptured).toHaveLength(1);
    expect(step1.metrics.estimatedAnnualSavingsUsd).toBe(1500);

    // Opponent later concedes flat $2,200/mo ($3,000/yr) + $200 waived renewal fee
    const step2 = updateMetricsForOpponentTurn(
      step1.metrics,
      "rent",
      "Alright, we can keep your rent at 2,200 a month and waive the renewal fee."
    );
    expect(step2.newlyCaptured).toHaveLength(2);
    // Should be 3000 + 200 = 3200 (not 1500 + 3000 + 200)
    expect(step2.metrics.estimatedAnnualSavingsUsd).toBe(3200);
  });

  it("tracks freeze count, interrupts, and builds a complete spoken scorecard", () => {
    let m = createInitialMetrics();
    m = updateMetricsForFreeze(m);
    m = updateMetricsForInterrupt(m);
    const afterWin = updateMetricsForOpponentTurn(
      m,
      "cancel",
      "I will waive the 180 dollar early termination fee and process your cancellation effective today, confirmation code AX-9042."
    ).metrics;

    expect(afterWin.freezeCount).toBe(1);
    expect(afterWin.interruptCount).toBe(1);
    expect(afterWin.estimatedAnnualSavingsUsd).toBe(1968);

    const scorecard = buildScorecard("CA-TEST", "cancel", afterWin);
    expect(scorecard.estimatedAnnualSavingsUsd).toBe(1968);
    expect(scorecard.summaryText).toContain("one thousand nine hundred sixty-eight dollars per year");
    expect(scorecard.summaryText).toContain("Hostile Retention Cancellation");
  });
});
