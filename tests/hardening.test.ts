import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { MemorySessionRepository } from "../src/db.js";
import { isExplicitUnfreezeCommand } from "../src/engine.js";
import {
  AnthropicStreamingClient,
  buildMessages,
  FallbackLlmClient,
  LlmClient,
  LlmStreamRequest,
  MockNegotiationClient,
} from "../src/llm.js";
import { createInitialMetrics } from "../src/metrics.js";
import { matchScenarioBySpeech } from "../src/scenarios.js";
import { createWsToken, maskCallSid, maskPhoneNumber, verifyWsToken } from "../src/security.js";
import { createAppServer, ServerInstance } from "../src/server.js";
import { TurnRecord } from "../src/types.js";

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function expectWsRejected(url: string, expectedStatus: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WebSocket upgrade to fail with ${expectedStatus}, but it opened`));
    });
    ws.once("unexpected-response", (_req, res) => {
      if (res.statusCode === expectedStatus) {
        resolve();
      } else {
        reject(new Error(`Expected HTTP ${expectedStatus}, got ${res.statusCode}`));
      }
    });
    ws.once("error", () => {
      // Handled by unexpected-response
    });
  });
}

function collectUntilLastText(ws: WebSocket, timeoutMs = 4000): Promise<{
  fullText: string;
  messages: Array<Record<string, any>>;
}> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, any>> = [];
    let fullText = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out. Collected: ${JSON.stringify(messages)}`));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString("utf8"));
      messages.push(msg);
      if (msg.type === "text") {
        fullText += msg.token || "";
        if (msg.last) {
          cleanup();
          resolve({ fullText: fullText.trim(), messages });
        }
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
    };
    ws.on("message", onMessage);
  });
}

describe("Security, Privacy, Reliability & Engine Hardening", () => {
  let instance: ServerInstance | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (instance) {
      await instance.close();
      instance = null;
    }
  });

  describe("1. WebSocket Auth (/ws) & Token Verification", () => {
    it("rejects unauthenticated, tampered, and expired /ws upgrades with 401, accepts valid /twiml token", async () => {
      instance = await createAppServer({ config: loadConfig({ LLM_MODE: "mock" }), mockDelayMs: 0 });
      const { port } = await instance.listen(0);

      // Missing token -> 401
      await expectWsRejected(`ws://127.0.0.1:${port}/ws`, 401);

      // Tampered token -> 401
      const goodToken = createWsToken(instance.wsAuthSecret, "CA-AUTH-1");
      await expectWsRejected(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(goodToken + "x")}`, 401);

      // Expired token -> 401
      const expiredToken = createWsToken(instance.wsAuthSecret, "CA-AUTH-1", 1000, Date.now() - 5000);
      await expectWsRejected(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(expiredToken)}`, 401);
      expect(verifyWsToken(instance.wsAuthSecret, expiredToken).valid).toBe(false);

      // Obtain real token from POST /twiml
      const twimlRes = await fetch(`http://127.0.0.1:${port}/twiml`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "CallSid=CA-TWIML-999",
      });
      expect(twimlRes.status).toBe(200);
      const xml = await twimlRes.text();
      const match = xml.match(/url="([^"]+)"/);
      expect(match).not.toBeNull();
      const wsUrl = match![1].replace(/&amp;/g, "&");
      expect(wsUrl).toContain("/ws?token=");

      // Valid token from /twiml opens /ws cleanly
      const ws = new WebSocket(wsUrl);
      await waitForOpen(ws);
      ws.close();
    });

    it("auto-enables TWILIO_VALIDATE_SIGNATURE when TWILIO_AUTH_TOKEN is set unless explicitly false", () => {
      const autoOn = loadConfig({ TWILIO_AUTH_TOKEN: "tok-abc" });
      expect(autoOn.twilioValidateSignature).toBe(true);

      const explicitOff = loadConfig({ TWILIO_AUTH_TOKEN: "tok-abc", TWILIO_VALIDATE_SIGNATURE: "false" });
      expect(explicitOff.twilioValidateSignature).toBe(false);

      const noToken = loadConfig({});
      expect(noToken.twilioValidateSignature).toBe(false);
    });
  });

  describe("2. Browser Simulator (/sim-ws) isolation & closed-session protection", () => {
    it("/sim-ws always uses mock LLM (never calls live LLM), generates server-side SIM-* callSid, and cannot overwrite closed sessions", async () => {
      let liveLlmCalled = false;
      const spyLiveLlm: LlmClient = {
        mode: "live",
        async streamReply() {
          liveLlmCalled = true;
          return "Should never be called by simulator";
        },
      };

      const repo = new MemorySessionRepository();
      await repo.init();
      // Pre-seed a closed Twilio session
      await repo.saveSession({
        callSid: "CA-CLOSED-001",
        sessionId: "SES-1",
        source: "twilio",
        fromNumber: "***-***-1111",
        toNumber: "***-***-3421",
        scenarioId: "rent",
        phase: "debrief",
        metrics: createInitialMetrics(),
        lastOpponentLine: "Original closed line",
        lastInterruptedUtterance: null,
        startedAt: "2026-12-19T10:00:00.000Z",
        endedAt: "2026-12-19T10:05:00.000Z",
        scorecard: null,
        turns: [],
      });

      instance = await createAppServer({
        config: loadConfig({ LLM_MODE: "mock" }),
        llm: spyLiveLlm,
        repo,
        mockDelayMs: 0,
      });
      const { port } = await instance.listen(0);

      const simWs = new WebSocket(`ws://127.0.0.1:${port}/sim-ws`);
      await waitForOpen(simWs);

      // Client tries to spoof the closed CallSid
      simWs.send(JSON.stringify({ type: "setup", callSid: "CA-CLOSED-001", from: "+15559998888" }));
      const opening = collectUntilLastText(simWs);
      simWs.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await opening;

      const reply = collectUntilLastText(simWs);
      simWs.send(JSON.stringify({ type: "prompt", voicePrompt: "Comparable units are $2,150." }));
      const r = await reply;
      expect(r.fullText.length).toBeGreaterThan(10);
      expect(liveLlmCalled).toBe(false);

      // Verify the closed session was NOT overwritten
      const closedSession = await repo.getSession("CA-CLOSED-001");
      expect(closedSession?.endedAt).toBe("2026-12-19T10:05:00.000Z");
      expect(closedSession?.lastOpponentLine).toBe("Original closed line");

      // Verify simulator session got a server-generated SIM-* ID
      const all = await repo.listSessions(10);
      const simSession = all.find((s) => s.callSid !== "CA-CLOSED-001");
      expect(simSession?.callSid).toMatch(/^SIM-/);
      expect(simSession?.fromNumber).toBe("Browser Simulator");

      simWs.close();
    });

    it("blocks overwriting a closed session directly in repository", async () => {
      const repo = new MemorySessionRepository();
      await repo.init();
      await repo.saveSession({
        callSid: "CA-LOCK-1",
        sessionId: "S1",
        fromNumber: "***-***-0001",
        toNumber: "***-***-3421",
        scenarioId: "rent",
        phase: "debrief",
        metrics: createInitialMetrics(),
        lastOpponentLine: "Final line",
        lastInterruptedUtterance: null,
        startedAt: "2026-12-19T10:00:00.000Z",
        endedAt: "2026-12-19T10:03:00.000Z",
        scorecard: null,
        turns: [],
      });

      // Attempt to overwrite endedAt -> null or append turn
      await repo.saveSession({
        callSid: "CA-LOCK-1",
        sessionId: "S2",
        fromNumber: "***-***-9999",
        toNumber: "***-***-3421",
        scenarioId: "salary",
        phase: "onboarding",
        metrics: createInitialMetrics(),
        lastOpponentLine: "Tampered",
        lastInterruptedUtterance: null,
        startedAt: "2026-12-19T11:00:00.000Z",
        endedAt: null,
        scorecard: null,
        turns: [],
      });
      await repo.appendTurn({
        id: "t-tamper",
        callSid: "CA-LOCK-1",
        speaker: "caller",
        phase: "negotiating",
        text: "Should not be appended",
        createdAt: new Date().toISOString(),
      });

      const saved = await repo.getSession("CA-LOCK-1");
      expect(saved?.endedAt).toBe("2026-12-19T10:03:00.000Z");
      expect(saved?.lastOpponentLine).toBe("Final line");
      expect(saved?.turns).toHaveLength(0);
    });
  });

  describe("3. Privacy & PII Masking", () => {
    it("masks phone numbers to last 4 digits and redacts long CallSids", () => {
      expect(maskPhoneNumber("+12692413421")).toBe("***-***-3421");
      expect(maskPhoneNumber("+1 (809) 555-0199")).toBe("***-***-0199");
      expect(maskPhoneNumber("Browser Simulator")).toBe("Browser Simulator");
      expect(maskPhoneNumber("Freeze-Frame Negotiator")).toBe("Freeze-Frame Negotiator");
      expect(maskPhoneNumber(null)).toBe("Unknown");

      expect(maskCallSid("CA7c30b132ec6f24c17fc898cf9a460014")).toBe("CA7c••••0014");
      expect(maskCallSid("SIM-1234ABCD")).toBe("SIM-1234ABCD");
    });

    it("public /api/sessions and /api/sessions/:callSid strip raw phone numbers and full transcripts", async () => {
      instance = await createAppServer({ config: loadConfig({ LLM_MODE: "mock" }), mockDelayMs: 0 });
      const { port } = await instance.listen(0);

      const token = createWsToken(instance.wsAuthSecret, "CA7c30b132ec6f24c17fc898cf9a460014");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      await waitForOpen(ws);

      ws.send(
        JSON.stringify({
          type: "setup",
          callSid: "CA7c30b132ec6f24c17fc898cf9a460014",
          from: "+18095559876",
          to: "+12692413421",
        })
      );
      const opening = collectUntilLastText(ws);
      ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await opening;

      const reply = collectUntilLastText(ws);
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: "My private secret passphrase is ALPHA-999" }));
      await reply;

      const listRes = await fetch(`http://127.0.0.1:${port}/api/sessions`);
      const listJson = JSON.stringify(await listRes.json());
      expect(listJson).not.toContain("8095559876");
      expect(listJson).not.toContain("ALPHA-999");
      expect(listJson).toContain("***-***-9876");
      expect(listJson).not.toContain('"turns"');

      const detailRes = await fetch(
        `http://127.0.0.1:${port}/api/sessions/CA7c30b132ec6f24c17fc898cf9a460014`
      );
      const detailBody = (await detailRes.json()) as { session: Record<string, any> };
      const detailJson = JSON.stringify(detailBody);
      expect(detailJson).not.toContain("8095559876");
      expect(detailJson).not.toContain("ALPHA-999");
      expect(detailBody.session.fromNumber).toBe("***-***-9876");
      expect(detailBody.session.turns).toBeUndefined();
      expect(detailBody.session.turnCount).toBeGreaterThanOrEqual(3);

      ws.close();
    });
  });

  describe("4. Real LLM First-Token Timeout & Fallback", () => {
    it("aborts hung Anthropic fetch on first-token timeout and automatically falls back to secondary LLM", async () => {
      let fetchAborted = false;
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              fetchAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        })
      );

      const hungAnthropic = new AnthropicStreamingClient(
        "fake-key",
        "https://api.anthropic.com",
        "claude-haiku-5-5",
        { firstTokenTimeoutMs: 60, totalTimeoutMs: 500 }
      );
      const fallbackMock = new MockNegotiationClient(0);
      const chain = new FallbackLlmClient([hungAnthropic, fallbackMock]);

      const tokens: string[] = [];
      const reply = await chain.streamReply(
        {
          role: "opponent",
          scenarioId: "rent",
          history: [],
          callerUtterance: "Comparable units are $2,150.",
          lastOpponentLine: "Renewal is $2,450.",
          metrics: createInitialMetrics(),
        },
        (tok) => tokens.push(tok),
        new AbortController().signal
      );

      expect(fetchAborted).toBe(true);
      expect(reply.length).toBeGreaterThan(20);
      expect(tokens.join("")).toContain("2,325");
    });
  });

  describe("5. Coach Phase Isolation", () => {
    it("excludes all frozen_coach turns (caller questions to Coach and Coach replies) from Opponent messages", () => {
      const history: TurnRecord[] = [
        {
          id: "1",
          callSid: "CA-1",
          speaker: "opponent",
          phase: "negotiating",
          text: "Your renewal is $2,450.",
          createdAt: "2026-12-19T10:00:00Z",
        },
        {
          id: "2",
          callSid: "CA-1",
          speaker: "caller",
          phase: "negotiating",
          text: "That is too high compared to nearby listings.",
          createdAt: "2026-12-19T10:00:10Z",
        },
        {
          id: "3",
          callSid: "CA-1",
          speaker: "caller",
          phase: "frozen_coach",
          text: "Coach, I am nervous—my max budget is actually $2,400, what should I say?",
          createdAt: "2026-12-19T10:00:20Z",
        },
        {
          id: "4",
          callSid: "CA-1",
          speaker: "coach",
          phase: "frozen_coach",
          text: "Never tell Marcus your ceiling. Anchor at $2,200.",
          createdAt: "2026-12-19T10:00:25Z",
        },
        {
          id: "5",
          callSid: "CA-1",
          speaker: "caller",
          phase: "frozen_coach",
          text: "unfreeze",
          createdAt: "2026-12-19T10:00:30Z",
        },
      ];

      const opponentMessages = buildMessages({
        role: "opponent",
        scenarioId: "rent",
        history,
        callerUtterance: "Hold my rent at $2,200 for an 18-month lease.",
        lastOpponentLine: "Your renewal is $2,450.",
        metrics: createInitialMetrics(),
      });

      const joined = opponentMessages.map((m) => m.content).join("\n");
      expect(joined).toContain("Your renewal is $2,450.");
      expect(joined).toContain("That is too high compared to nearby listings.");
      expect(joined).toContain("Hold my rent at $2,200 for an 18-month lease.");
      expect(joined).not.toContain("my max budget is actually $2,400");
      expect(joined).not.toContain("Never tell Marcus your ceiling");
      expect(joined).not.toContain("unfreeze");
    });
  });

  describe("6. Engine fixes: partial interrupted reply, unfreeze precision, scenario matching, handleClose race", () => {
    it("saves non-empty partial opponent reply when interrupted mid-stream", async () => {
      const slowLlm: LlmClient = {
        mode: "mock",
        async streamReply(_req, onToken, signal) {
          const chunks = ["Listen, ", "every unit ", "on this block ", "is twenty-five hundred."];
          let acc = "";
          for (const c of chunks) {
            if (signal.aborted) throw new DOMException("Aborted", "AbortError");
            acc += c;
            onToken(c);
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 45);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true }
              );
            });
          }
          return acc;
        },
      };

      const repo = new MemorySessionRepository();
      await repo.init();
      instance = await createAppServer({
        config: loadConfig({ LLM_MODE: "mock" }),
        llm: slowLlm,
        repo,
      });
      const { port } = await instance.listen(0);
      const token = createWsToken(instance.wsAuthSecret, "CA-PARTIAL-1");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      await waitForOpen(ws);

      ws.send(JSON.stringify({ type: "setup", callSid: "CA-PARTIAL-1" }));
      const opening = collectUntilLastText(ws);
      ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await opening;

      ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Can we lower the rent?" }));
      await new Promise((r) => setTimeout(r, 110));
      ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Listen, every unit" }));
      await new Promise((r) => setTimeout(r, 80));

      const session = await repo.getSession("CA-PARTIAL-1");
      const interruptedTurn = session?.turns.find((t) => t.speaker === "opponent" && t.interrupted);
      expect(interruptedTurn).toBeDefined();
      expect(interruptedTurn?.text).toContain("Listen");

      ws.close();
    });

    it("does NOT unfreeze on Coach questions like 'Should I continue pushing?' but DOES unfreeze on explicit commands", () => {
      expect(isExplicitUnfreezeCommand("Should I continue pushing?")).toBe(false);
      expect(isExplicitUnfreezeCommand("Can I resume talking about comps?")).toBe(false);
      expect(isExplicitUnfreezeCommand("I want to continue anchoring at 2200")).toBe(false);

      expect(isExplicitUnfreezeCommand("unfreeze")).toBe(true);
      expect(isExplicitUnfreezeCommand("unfreeze the call")).toBe(true);
      expect(isExplicitUnfreezeCommand("put me back in")).toBe(true);
      expect(isExplicitUnfreezeCommand("Okay, resume.")).toBe(true);
      expect(isExplicitUnfreezeCommand("Sending zero to unfreeze")).toBe(true);
      expect(isExplicitUnfreezeCommand("I'm ready")).toBe(true);
    });

    it("selects 'salary' for 'I want one raise' instead of falsely matching 'one' -> 'rent'", () => {
      expect(matchScenarioBySpeech("I want one raise")?.id).toBe("salary");
      expect(matchScenarioBySpeech("Give me one cancellation scenario")?.id).toBe("cancel");
      expect(matchScenarioBySpeech("Option one please")?.id).toBe("rent");
      expect(matchScenarioBySpeech("Number two")?.id).toBe("salary");
      expect(matchScenarioBySpeech("three")?.id).toBe("cancel");
    });

    it("handleClose serializes with in-flight turns so endedAt and scorecard are never overwritten", async () => {
      const slowLlm: LlmClient = {
        mode: "mock",
        async streamReply(_req, onToken, signal) {
          await new Promise((r) => setTimeout(r, 60));
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          onToken("Late reply");
          return "Late reply";
        },
      };

      const repo = new MemorySessionRepository();
      await repo.init();
      instance = await createAppServer({
        config: loadConfig({ LLM_MODE: "mock" }),
        llm: slowLlm,
        repo,
      });
      const { port } = await instance.listen(0);
      const token = createWsToken(instance.wsAuthSecret, "CA-CLOSE-RACE");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      await waitForOpen(ws);

      ws.send(JSON.stringify({ type: "setup", callSid: "CA-CLOSE-RACE" }));
      const opening = collectUntilLastText(ws);
      ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await opening;

      // Fire a prompt and immediately hang up mid-flight
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hold my rent at $2,200." }));
      await new Promise((r) => setTimeout(r, 15));
      ws.close();
      await new Promise((r) => setTimeout(r, 150));

      const saved = await repo.getSession("CA-CLOSE-RACE");
      expect(saved?.endedAt).not.toBeNull();
      expect(saved?.scorecard).not.toBeNull();
    });
  });
});
