import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { LlmClient, LlmStreamRequest } from "../src/llm.js";
import crypto from "node:crypto";
import { createWsToken, maskCallSid } from "../src/security.js";
import { createAppServer, ServerInstance } from "../src/server.js";

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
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
      reject(new Error(`Timed out waiting for last=true text frame. Collected: ${JSON.stringify(messages)}`));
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

describe("Freeze-Frame Negotiator HTTP + ConversationRelay WebSocket integration", () => {
  let instance: ServerInstance | null = null;

  afterEach(async () => {
    if (instance) {
      await instance.close();
      instance = null;
    }
  });

  it("serves /health, /twiml, static dashboard /, and validates Twilio signatures when enabled", async () => {
    const config = {
      ...loadConfig({ LLM_MODE: "mock" }),
      twilioValidateSignature: true,
      twilioAuthToken: "secret-token-xyz",
    };
    instance = await createAppServer({ config, mockDelayMs: 0 });
    const { port } = await instance.listen(0);
    const base = `http://127.0.0.1:${port}`;

    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, any>;
    expect(health.status).toBe("ok");
    expect(health.mode).toBe("mock");
    expect(health.dbBackend).toBe("memory");

    const dashRes = await fetch(`${base}/`);
    expect(dashRes.status).toBe(200);
    expect(await dashRes.text()).toContain("Freeze-Frame Negotiator");

    // Unsigned GET /twiml should also be rejected with 403 when TWILIO_VALIDATE_SIGNATURE=true
    const unsignedGet = await fetch(`${base}/twiml`);
    expect(unsignedGet.status).toBe(403);

    // Signed GET /twiml succeeds and includes a signed /ws?token=... URL
    const getUrl = `${base}/twiml`;
    const validGetSig = crypto.createHmac("sha1", "secret-token-xyz").update(getUrl, "utf8").digest("base64");
    const getTwiml = await fetch(getUrl, { headers: { "x-twilio-signature": validGetSig } });
    expect(getTwiml.status).toBe(200);
    const twimlXml = await getTwiml.text();
    expect(twimlXml).toContain("<ConversationRelay");
    expect(twimlXml).toContain('dtmfDetection="true"');
    expect(twimlXml).toContain("/ws?token=");

    // Unsigned POST /twiml should be rejected with 403 when TWILIO_VALIDATE_SIGNATURE=true
    const badPost = await fetch(`${base}/twiml`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "CallSid=CA123",
    });
    expect(badPost.status).toBe(403);
  });

  it("runs full ConversationRelay flow: setup -> DTMF 1 -> prompt -> 0 freeze/coach -> 0 unfreeze -> # debrief + scorecard", async () => {
    const config = loadConfig({ LLM_MODE: "mock" });
    instance = await createAppServer({ config, mockDelayMs: 0 });
    const { port } = await instance.listen(0);

    // Connect dashboard subscriber to observe live broadcasts
    const dashWs = new WebSocket(`ws://127.0.0.1:${port}/dashboard-ws`);
    const dashEvents: Array<Record<string, any>> = [];
    dashWs.on("message", (d) => dashEvents.push(JSON.parse(d.toString("utf8"))));
    await waitForOpen(dashWs);

    const token = createWsToken(instance.wsAuthSecret, "CA-FLOW-001");
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    await waitForOpen(ws);

    // 1. Setup
    ws.send(
      JSON.stringify({
        type: "setup",
        callSid: "CA-FLOW-001",
        sessionId: "SES-FLOW-001",
        from: "+18095550101",
        to: "+18095550199",
      })
    );

    // 2. Select Scenario 1 (Rent Reduction) via DTMF
    const openingPromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    const opening = await openingPromise;
    expect(opening.fullText).toContain("Marcus Vance");
    expect(opening.messages.some((m) => m.type === "language" && m.ttsLanguage === "en-US")).toBe(true);

    // 3. Press 0 -> Freeze-Frame Tactical Coach (switches to en-GB voice)
    const freezePromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    const freeze = await freezePromise;
    expect(freeze.fullText).toContain("Scene frozen. Coach here.");
    expect(freeze.messages.some((m) => m.type === "language" && m.ttsLanguage === "en-GB")).toBe(true);

    // 4. Ask Coach a follow-up while frozen
    const coachFollowupPromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What lease length should I offer?" }));
    const coachFollowup = await coachFollowupPromise;
    expect(coachFollowup.fullText.toLowerCase()).toContain("eighteen-month");

    // 5. Press 0 again -> Unfreeze back to Opponent (en-US voice)
    const unfreezePromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    const unfreeze = await unfreezePromise;
    expect(unfreeze.fullText).toContain("Unfreezing");
    expect(unfreeze.messages.some((m) => m.type === "language" && m.ttsLanguage === "en-US")).toBe(true);

    // 6. Deliver strong anchor move -> Opponent concedes $2,200 flat + $200 fee waiver ($3,200/yr)
    const replyPromise = collectUntilLastText(ws);
    ws.send(
      JSON.stringify({
        type: "prompt",
        voicePrompt:
          "Comparable units are $2,150 and one month of vacancy costs you $2,200. Hold my rent flat at $2,200 for an 18-month lease or I start touring this weekend.",
      })
    );
    const reply = await replyPromise;
    expect(reply.fullText).toContain("two thousand two hundred dollars");
    expect(reply.fullText.toLowerCase()).toContain("waive");

    // 7. Press # -> Spoken Debrief & Scorecard persistence
    const debriefPromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "#" }));
    const debrief = await debriefPromise;
    expect(debrief.fullText).toContain("Debrief complete");
    expect(debrief.fullText).toContain("three thousand two hundred dollars per year");
    expect(debrief.fullText).not.toMatch(/\d,\d{3}/);

    // Verify REST API persistence
    const sessionsRes = await fetch(`http://127.0.0.1:${port}/api/sessions/CA-FLOW-001`);
    expect(sessionsRes.status).toBe(200);
    const { session } = (await sessionsRes.json()) as { session: Record<string, any> };
    expect(session.phase).toBe("debrief");
    expect(session.metrics.freezeCount).toBe(1);
    expect(session.metrics.estimatedAnnualSavingsUsd).toBe(3200);
    expect(session.scorecard.estimatedAnnualSavingsUsd).toBe(3200);

    // Verify dashboard received live events including frozen_coach & scorecard
    expect(dashEvents.some((e) => e.type === "phase_changed" && e.phase === "frozen_coach")).toBe(true);
    expect(dashEvents.some((e) => e.type === "scorecard" && e.callSid === maskCallSid("CA-FLOW-001"))).toBe(true);
    expect(JSON.stringify(dashEvents)).not.toContain("8095550101");

    ws.close();
    dashWs.close();
  });

  it("supports voice scenario selection and immediate interrupt stream cancellation + opponent adaptation", async () => {
    let abortObserved = false;
    let sawInterruptedContext = false;

    const slowAbortableLlm: LlmClient = {
      mode: "mock",
      async streamReply(req: LlmStreamRequest, onToken, signal): Promise<string> {
        if (req.interruptedUtterance) {
          sawInterruptedContext = true;
          const adapted = "Whoa, you cut me off—alright, let us talk real numbers.";
          onToken(adapted);
          return adapted;
        }

        const tokens = ["First ", "part ", "of ", "a ", "long ", "corporate ", "speech."];
        let acc = "";
        for (const tok of tokens) {
          if (signal.aborted) {
            abortObserved = true;
            throw new DOMException("Aborted", "AbortError");
          }
          acc += tok;
          onToken(tok);
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 60);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                abortObserved = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true }
            );
          });
        }
        return acc;
      },
    };

    const config = loadConfig({ LLM_MODE: "mock" });
    instance = await createAppServer({ config, llm: slowAbortableLlm });
    const { port } = await instance.listen(0);

    const token = createWsToken(instance.wsAuthSecret, "CA-INT-002");
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    await waitForOpen(ws);

    ws.send(JSON.stringify({ type: "setup", callSid: "CA-INT-002" }));

    // Voice scenario selection ("salary")
    const openingPromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I want the salary raise scenario" }));
    const opening = await openingPromise;
    expect(opening.fullText).toContain("Claire");

    // Trigger slow opponent stream, then send interrupt mid-stream
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I want to talk about my pay." }));
    await new Promise((r) => setTimeout(r, 90));
    ws.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt: "First part of a long",
        durationUntilInterruptMs: 90,
      })
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(abortObserved).toBe(true);

    // Next caller prompt should see the interrupted context passed to LLM
    const adaptedPromise = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Skip the policy speech—let us talk $130,000." }));
    const adapted = await adaptedPromise;
    expect(sawInterruptedContext).toBe(true);
    expect(adapted.fullText).toContain("cut me off");

    ws.close();
  });
});
