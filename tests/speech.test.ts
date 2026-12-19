import { describe, expect, it } from "vitest";
import { normalizeForSpeech, numberToWords } from "../src/speech.js";
import { buildScorecard, createInitialMetrics } from "../src/metrics.js";

describe("Spoken number normalization for TTS", () => {
  it("spells out thousands naturally", () => {
    expect(numberToWords(0)).toBe("zero");
    expect(numberToWords(1500)).toBe("one thousand five hundred");
    expect(numberToWords(2200)).toBe("two thousand two hundred");
    expect(numberToWords(3200)).toBe("three thousand two hundred");
    expect(numberToWords(10000)).toBe("ten thousand");
    expect(numberToWords(128000)).toBe("one hundred twenty-eight thousand");
  });

  it("never leaves '3,200' for TTS to read as 'three two hundred'", () => {
    for (const input of [
      "worth an estimated 3,200 dollars per year.",
      "worth an estimated $3,200 per year.",
      "worth an estimated 3200 dollars per year.",
      "worth an estimated $3,200 dollars per year.",
    ]) {
      const out = normalizeForSpeech(input);
      expect(out).toContain("three thousand two hundred dollars");
      expect(out).not.toMatch(/\d/);
      expect(out).not.toMatch(/three two hundred/);
    }
    expect(normalizeForSpeech("$3,200")).toBe("three thousand two hundred dollars");
  });

  it("handles other amounts, keeps codes and small numbers intact", () => {
    expect(normalizeForSpeech("flat at 2,200 dollars a month")).toBe("flat at two thousand two hundred dollars a month");
    expect(normalizeForSpeech("waive the 200 dollar renewal fee")).toBe("waive the two hundred dollar renewal fee");
    expect(normalizeForSpeech("saved 1500 and 10000")).toBe("saved one thousand five hundred and ten thousand");
    expect(normalizeForSpeech("your confirmation code is AX-9042")).toBe("your confirmation code is AX-9042");
    expect(normalizeForSpeech("Press 0 whenever you are ready")).toBe("Press 0 whenever you are ready");
    expect(normalizeForSpeech("score is 94 out of 100")).toBe("score is 94 out of 100");
  });

  it("builds the spoken debrief with words for the annual savings", () => {
    const metrics = { ...createInitialMetrics(), estimatedAnnualSavingsUsd: 3200 };
    metrics.concessionsWon = [{ id: "x", label: "Held rent flat", annualUsdValue: 3200, capturedAt: new Date().toISOString() }];
    const sc = buildScorecard("CA-SPEECH", "rent", metrics);
    expect(sc.summaryText).toContain("three thousand two hundred dollars per year");
    expect(sc.summaryText).not.toContain("3,200");
  });
});
