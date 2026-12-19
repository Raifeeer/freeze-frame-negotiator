import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { LlmClient, LlmStreamRequest } from "../src/llm.js";
import { createWsToken } from "../src/security.js";
import { createAppServer, ServerInstance } from "../src/server.js";

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

interface Frame { type: string; token?: string; last?: boolean; ttsLanguage?: string }

function collectUntilLastText(ws: WebSocket, timeoutMs = 4000): Promise<{ fullText: string; messages: Frame[] }> {
  return new Promise((resolve, reject) => {
    const messages: Frame[] = [];
    let fullText = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out. Collected: ${JSON.stringify(messages)}`));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString("utf8")) as Frame;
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

/** Collect every frame for a fixed window (to assert what was NOT spoken). */
function collectFor(ws: WebSocket, ms: number): Promise<Frame[]> {
  return new Promise((resolve) => {
    const messages: Frame[] = [];
    const onMessage = (raw: WebSocket.RawData) => messages.push(JSON.parse(raw.toString("utf8")));
    ws.on("message", onMessage);
    setTimeout(() => {
      ws.off("message", onMessage);
      resolve(messages);
    }, ms);
  });
}

const textOf = (frames: Frame[]) => frames.filter((f) => f.type === "text").map((f) => f.token || "").join("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Slow coach that ignores nothing: streams word by word, abortable. */
function slowCoachLlm(onCoachAbort: () => void): LlmClient {
  return {
    mode: "mock",
    async streamReply(req: LlmStreamRequest, onToken, signal): Promise<string> {
      if (req.role !== "coach" || !req.callerUtterance) {
        const quick = req.role === "coach" ? "Anchor at twenty-two hundred flat." : "Opponent reply.";
        onToken(quick);
        return quick;
      }
      const tokens = ["Scene ", "advice ", "one. ", "Scene ", "advice ", "two. ", "Press? "];
      let acc = "";
      for (const tok of tokens) {
        await sleep(50);
        if (signal.aborted) {
          onCoachAbort();
          throw new DOMException("Aborted", "AbortError");
        }
        acc += tok;
        onToken(tok);
      }
      return acc;
    },
  };
}

async function startFrozenCall(port: number, callSid: string, secret: string): Promise<WebSocket> {
  const token = createWsToken(secret, callSid);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  await waitForOpen(ws);
  ws.send(JSON.stringify({ type: "setup", callSid }));
  const opening = collectUntilLastText(ws);
  ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
  await opening;
  const freeze = collectUntilLastText(ws);
  ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
  const f = await freeze;
  expect(f.fullText).toContain("Scene frozen");
  return ws;
}

async function getPhase(port: number, callSid: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${callSid}`);
  const { session } = (await res.json()) as { session: { phase: string } };
  return session.phase;
}

describe("Clean unfreeze from frozen_coach", () => {
  let instance: ServerInstance | null = null;
  afterEach(async () => {
    if (instance) await instance.close();
    instance = null;
  });

  it("DTMF 0 while frozen aborts the in-flight Coach answer and unfreezes exactly once", async () => {
    let coachAborted = false;
    instance = await createAppServer({
      config: loadConfig({ LLM_MODE: "mock" }),
      llm: slowCoachLlm(() => (coachAborted = true)),
    });
    const { port } = await instance.listen(0);
    const ws = await startFrozenCall(port, "CA-UNF-DTMF", instance.wsAuthSecret);

    // Caller asks the Coach something; Coach starts answering slowly
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What should I say next?" }));
    await sleep(120);

    // Caller presses 0 mid-answer -> must unfreeze immediately, no stale Coach text after
    const unfreeze = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    const u = await unfreeze;
    expect(u.fullText).toContain("Unfreezing. Back in the room, go ahead with your move.");
    expect(u.messages.some((m) => m.type === "language" && m.ttsLanguage === "en-US")).toBe(true);

    const after = await collectFor(ws, 500);
    expect(coachAborted).toBe(true);
    expect(textOf(after)).not.toContain("advice");
    expect(textOf(after)).not.toContain("Scene frozen");
    expect(textOf(after)).not.toContain("ready to unfreeze");
    expect(await getPhase(port, "CA-UNF-DTMF")).toBe("negotiating");
    ws.close();
  });

  it("voice 'Sending zero to unfreeze' right before DTMF 0 unfreezes once and does not re-freeze", async () => {
    instance = await createAppServer({ config: loadConfig({ LLM_MODE: "mock" }), mockDelayMs: 0 });
    const { port } = await instance.listen(0);
    const ws = await startFrozenCall(port, "CA-UNF-VOICE", instance.wsAuthSecret);

    const unfreeze = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Sending zero to unfreeze", last: true }));
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    const u = await unfreeze;
    expect(u.fullText).toContain("Unfreezing");
    expect(u.messages.some((m) => m.type === "language" && m.ttsLanguage === "en-US")).toBe(true);

    const after = await collectFor(ws, 400);
    expect(textOf(after)).not.toContain("Scene frozen");
    expect(textOf(after)).not.toContain("Coach here");
    expect(await getPhase(port, "CA-UNF-VOICE")).toBe("negotiating");
    ws.close();
  });

  it("DTMF 0 first, then the late voice phrase 'Sending zero to unfreeze', stays unfrozen", async () => {
    instance = await createAppServer({ config: loadConfig({ LLM_MODE: "mock" }), mockDelayMs: 0 });
    const { port } = await instance.listen(0);
    const ws = await startFrozenCall(port, "CA-UNF-LATE", instance.wsAuthSecret);

    const unfreeze = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Sending zero to unfreeze.", last: true }));
    const u = await unfreeze;
    expect(u.fullText).toContain("Unfreezing");

    const after = await collectFor(ws, 400);
    expect(textOf(after)).toBe("");
    expect(await getPhase(port, "CA-UNF-LATE")).toBe("negotiating");
    ws.close();
  });

  it("voice-only 'unfreeze' works, and a deliberate later 0 still freezes again", async () => {
    instance = await createAppServer({ config: loadConfig({ LLM_MODE: "mock" }), mockDelayMs: 0 });
    const { port } = await instance.listen(0);
    const ws = await startFrozenCall(port, "CA-UNF-ONLY", instance.wsAuthSecret);

    // A normal Coach question must still get a Coach answer
    const q = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What lease length should I offer?", last: true }));
    expect((await q).fullText.toLowerCase()).toContain("eighteen-month");

    const unfreeze = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Okay, resume.", last: true }));
    expect((await unfreeze).fullText).toContain("Unfreezing");
    expect(await getPhase(port, "CA-UNF-ONLY")).toBe("negotiating");

    await sleep(2700);
    const refreeze = collectUntilLastText(ws);
    ws.send(JSON.stringify({ type: "dtmf", digit: "0" }));
    expect((await refreeze).fullText).toContain("Scene frozen");
    expect(await getPhase(port, "CA-UNF-ONLY")).toBe("frozen_coach");
    ws.close();
  });
});
