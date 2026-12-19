import { describe, expect, it } from "vitest";
import { createSessionRepository, MemorySessionRepository } from "../src/db.js";
import { createInitialMetrics } from "../src/metrics.js";
import { SessionRecord } from "../src/types.js";

describe("Session repository fallback", () => {
  it("falls back to in-memory repository when DATABASE_URL is unset", async () => {
    const repo = await createSessionRepository(null);
    expect(repo.backend).toBe("memory");
    expect(repo).toBeInstanceOf(MemorySessionRepository);

    const session: SessionRecord = {
      callSid: "CA-MEM-1",
      sessionId: "SES-1",
      fromNumber: "+15551234567",
      toNumber: "+15557654321",
      scenarioId: "rent",
      phase: "negotiating",
      metrics: createInitialMetrics(),
      lastOpponentLine: "Rent is going up.",
      lastInterruptedUtterance: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      scorecard: null,
      turns: [],
    };

    await repo.saveSession(session);
    await repo.appendTurn({
      id: "turn-1",
      callSid: "CA-MEM-1",
      speaker: "opponent",
      phase: "negotiating",
      text: "Rent is going up.",
      createdAt: new Date().toISOString(),
    });

    const loaded = await repo.getSession("CA-MEM-1");
    expect(loaded).not.toBeNull();
    expect(loaded?.turns).toHaveLength(1);
    expect((await repo.listSessions()).length).toBe(1);
    await repo.close();
  });
});
