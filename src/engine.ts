import crypto from "node:crypto";
import { WebSocket } from "ws";
import { DashboardHub } from "./dashboardHub.js";
import { SessionRepository } from "./db.js";
import { LlmClient } from "./llm.js";
import {
  buildScorecard,
  createInitialMetrics,
  updateMetricsForCallerTurn,
  updateMetricsForFreeze,
  updateMetricsForInterrupt,
  updateMetricsForOpponentTurn,
} from "./metrics.js";
import { normalizeForSpeech } from "./speech.js";
import { matchScenarioByDigit, matchScenarioBySpeech, SCENARIOS } from "./scenarios.js";
import {
  CallPhase,
  ScenarioDefinition,
  SessionRecord,
  SpeakerRole,
  TurnRecord,
  TwilioInboundMessage,
  TwilioOutboundMessage,
} from "./types.js";

export interface CallEngineDeps {
  llm: LlmClient;
  repo: SessionRepository;
  dashboard: DashboardHub;
  onSessionChange?: () => void;
}

export class CallSessionController {
  private session: SessionRecord | null = null;
  private activeAbortController: AbortController | null = null;
  private processingQueue: Promise<void> = Promise.resolve();
  /** Bumped on every abort so stale streamed replies can never emit tokens afterwards. */
  private streamEpoch = 0;
  /** Timestamp of the last unfreeze, used to swallow a duplicate 0 / voice "unfreeze" in the same gesture. */
  private lastUnfreezeAt = 0;
  private speechBuffer = "";

  private static readonly UNFREEZE_INTENT =
    /\b(unfreeze|un-freeze|resume|back in|go back|continue|send(?:ing)? (?:a )?zero|press(?:ing)? (?:a )?zero)\b/i;
  private static readonly DUPLICATE_GESTURE_MS = 2500;

  constructor(
    private readonly ws: WebSocket,
    private readonly deps: CallEngineDeps
  ) {}

  getSession(): SessionRecord | null {
    return this.session;
  }

  handleRawMessage(raw: string): void {
    let msg: TwilioInboundMessage;
    try {
      msg = JSON.parse(raw) as TwilioInboundMessage;
    } catch {
      return;
    }

    // Interrupts must abort immediately without waiting in the serialized queue!
    if (msg.type === "interrupt") {
      this.handleInterruptImmediate(msg.utteranceUntilInterrupt ?? "");
      return;
    }

    // Pressing 0 (Freeze-Frame) or # (Debrief) should also preempt any active speech stream immediately
    if (msg.type === "dtmf" && (msg.digit === "0" || msg.digit === "#")) {
      this.abortActiveStream();
    }

    this.processingQueue = this.processingQueue
      .then(() => this.dispatchMessage(msg))
      .catch((err) => {
        if ((err as { name?: string })?.name === "AbortError") return;
        console.error("[engine] Error handling message:", err);
      });
  }

  async handleClose(): Promise<void> {
    this.abortActiveStream();
    if (!this.session) return;

    this.session.endedAt = new Date().toISOString();
    if (!this.session.scorecard && this.session.scenarioId) {
      this.session.scorecard = buildScorecard(
        this.session.callSid,
        this.session.scenarioId,
        this.session.metrics
      );
    }

    await this.deps.repo.saveSession(this.session);
    this.deps.dashboard.broadcast({
      type: "call_ended",
      callSid: this.session.callSid,
    });
  }

  private async dispatchMessage(msg: TwilioInboundMessage): Promise<void> {
    switch (msg.type) {
      case "setup":
        await this.handleSetup(msg);
        break;
      case "dtmf":
        await this.handleDtmf(msg.digit);
        break;
      case "prompt":
        await this.handlePrompt(msg.voicePrompt);
        break;
      case "error":
        console.warn("[twilio] ConversationRelay error:", msg.description);
        break;
      default:
        break;
    }
  }

  private async handleSetup(msg: Extract<TwilioInboundMessage, { type: "setup" }>): Promise<void> {
    const callSid = msg.callSid || `SIM-${crypto.randomUUID().slice(0, 8)}`;
    const sessionId = msg.sessionId || `SES-${crypto.randomUUID().slice(0, 8)}`;

    this.session = {
      callSid,
      sessionId,
      fromNumber: msg.from || "Browser Simulator",
      toNumber: msg.to || "Freeze-Frame Negotiator",
      scenarioId: null,
      phase: "onboarding",
      metrics: createInitialMetrics(),
      lastOpponentLine: "",
      lastInterruptedUtterance: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      scorecard: null,
      turns: [],
    };

    await this.deps.repo.saveSession(this.session);
    this.deps.dashboard.broadcast({
      type: "call_started",
      session: structuredClone(this.session),
    });

    // Optional custom parameter pre-selection (e.g. simulator or direct routing)
    const preselected = msg.customParameters?.scenario;
    if (preselected && preselected in SCENARIOS) {
      await this.startScenario(SCENARIOS[preselected as keyof typeof SCENARIOS]);
    }
  }

  private async handleDtmf(digit: string): Promise<void> {
    const session = this.ensureSession();
    const clean = digit.trim();

    if (session.phase === "onboarding" || session.phase === "debrief") {
      const scenario = matchScenarioByDigit(clean);
      if (scenario) {
        if (session.phase === "debrief") {
          session.metrics = createInitialMetrics();
          session.scorecard = null;
          session.lastOpponentLine = "";
          session.lastInterruptedUtterance = null;
        }
        await this.startScenario(scenario);
        return;
      }
      this.sendSpokenText("Press 1 for Rent Reduction, 2 for Salary Raise, or 3 for Hostile Cancellation.");
      return;
    }

    if (clean === "0") {
      if (session.phase === "frozen_coach") {
        // Abort any Coach answer in flight so nothing stale can be spoken after unfreezing.
        this.abortActiveStream();
        this.speechBuffer = "";
        await this.exitFreezeFrameCoach();
      } else if (session.phase === "negotiating") {
        if (Date.now() - this.lastUnfreezeAt < CallSessionController.DUPLICATE_GESTURE_MS) {
          // Same gesture as a voice "unfreeze" that already unfroze the scene
          // (caller said "sending zero to unfreeze" and pressed 0): do not re-freeze.
          return;
        }
        await this.enterFreezeFrameCoach();
      }
      return;
    }

    if (clean === "#") {
      await this.enterDebrief();
      return;
    }

    // Any other digit during active call reminds the caller of the tactical controls
    if (session.phase === "negotiating") {
      this.sendSpokenText("Press 0 to freeze the scene for your tactical coach, or pound for your debrief.");
    }
  }

  private async handlePrompt(voicePrompt: string): Promise<void> {
    const text = (voicePrompt || "").trim();
    if (!text) return;

    const session = this.ensureSession();

    if (session.phase === "onboarding") {
      const matched = matchScenarioBySpeech(text);
      if (matched) {
        await this.recordTurn("caller", text);
        await this.startScenario(matched);
      } else {
        await this.recordTurn("caller", text);
        this.sendSpokenText(
          "Please choose a scenario: press 1 or say Rent, press 2 or say Salary, or press 3 or say Cancel."
        );
      }
      return;
    }

    if (session.phase === "debrief") {
      await this.recordTurn("caller", text);
      const matched = matchScenarioBySpeech(text);
      if (matched) {
        session.metrics = createInitialMetrics();
        session.scorecard = null;
        await this.startScenario(matched);
      } else if (/\b(again|restart|new|another)\b/i.test(text)) {
        await this.setPhase("onboarding");
        this.sendSpokenText(
          "Ready for another round. Press 1 for Rent Reduction, 2 for Salary Raise, or 3 for Hostile Cancellation."
        );
      } else {
        this.sendSpokenText(
          "Your scorecard is saved. Press 1, 2, or 3 anytime to start a fresh negotiation, or hang up when ready."
        );
      }
      return;
    }

    if (session.phase === "frozen_coach") {
      await this.recordTurn("caller", text);
      // Caller can say "unfreeze", "resume", "sending zero"... by voice as well as pressing 0
      if (CallSessionController.UNFREEZE_INTENT.test(text)) {
        this.abortActiveStream();
        this.speechBuffer = "";
        await this.exitFreezeFrameCoach();
        return;
      }
      await this.streamCoachTurn(text);
      return;
    }

    // Active negotiation turn
    if (
      CallSessionController.UNFREEZE_INTENT.test(text) &&
      Date.now() - this.lastUnfreezeAt < CallSessionController.DUPLICATE_GESTURE_MS
    ) {
      // Voice phrase (e.g. "sending zero to unfreeze") transcribed right after the DTMF 0
      // already unfroze the scene: record it, but do not hand it to the opponent as a move.
      await this.recordTurn("caller", text);
      return;
    }
    session.metrics = updateMetricsForCallerTurn(session.metrics, text);
    await this.recordTurn("caller", text);

    // Allow voice command to end/debrief cleanly
    if (/\b(end call|give me (my )?debrief|scorecard|wrap up)\b/i.test(text)) {
      await this.enterDebrief();
      return;
    }

    await this.streamOpponentTurn(text);
  }

  private handleInterruptImmediate(utteranceUntilInterrupt: string): void {
    this.abortActiveStream();

    if (!this.session) return;
    if (this.session.phase !== "negotiating") return;

    this.session.metrics = updateMetricsForInterrupt(this.session.metrics);
    this.session.lastInterruptedUtterance =
      utteranceUntilInterrupt || this.session.lastOpponentLine.slice(0, 80);

    void this.deps.repo.saveSession(this.session);
    this.deps.dashboard.broadcast({
      type: "interrupt",
      callSid: this.session.callSid,
      utteranceUntilInterrupt: this.session.lastInterruptedUtterance,
      metrics: structuredClone(this.session.metrics),
    });
  }

  private async startScenario(scenario: ScenarioDefinition): Promise<void> {
    const session = this.ensureSession();
    session.scenarioId = scenario.id;
    session.lastOpponentLine = scenario.openingLine;
    await this.setPhase("negotiating");

    // Ensure Opponent voice (en-US)
    this.send({ type: "language", ttsLanguage: "en-US" });
    this.sendSpokenText(scenario.openingLine);
    await this.recordTurn("opponent", scenario.openingLine);
  }

  private async enterFreezeFrameCoach(): Promise<void> {
    const session = this.ensureSession();
    if (!session.scenarioId) return;

    session.metrics = updateMetricsForFreeze(session.metrics);
    await this.setPhase("frozen_coach");

    // Switch ConversationRelay TTS to Coach voice (en-GB)
    this.send({ type: "language", ttsLanguage: "en-GB" });
    this.send({ type: "text", token: "Scene frozen. Coach here. ", last: false });

    await this.streamCoachTurn(undefined, "Scene frozen. Coach here. ");
  }

  private async exitFreezeFrameCoach(): Promise<void> {
    const session = this.ensureSession();
    await this.setPhase("negotiating");
    this.lastUnfreezeAt = Date.now();

    // Switch ConversationRelay TTS back to Opponent voice (en-US)
    this.send({ type: "language", ttsLanguage: "en-US" });
    const cue = "Unfreezing. Back in the room, go ahead with your move.";
    this.sendSpokenText(cue);
    await this.recordTurn("system", cue);
  }

  private async enterDebrief(): Promise<void> {
    const session = this.ensureSession();
    await this.setPhase("debrief");

    const scorecard = buildScorecard(session.callSid, session.scenarioId, session.metrics);
    session.scorecard = scorecard;
    await this.deps.repo.saveSession(session);

    // Deliver Debrief in Coach voice
    this.send({ type: "language", ttsLanguage: "en-GB" });
    this.sendSpokenText(scorecard.summaryText);
    await this.recordTurn("coach", scorecard.summaryText);

    this.deps.dashboard.broadcast({
      type: "scorecard",
      callSid: session.callSid,
      scorecard: structuredClone(scorecard),
      metrics: structuredClone(session.metrics),
    });
  }

  private async streamOpponentTurn(callerUtterance: string): Promise<void> {
    const session = this.ensureSession();
    if (!session.scenarioId) return;

    const controller = new AbortController();
    this.activeAbortController = controller;
    const epoch = this.streamEpoch;
    const interruptedContext = session.lastInterruptedUtterance;
    session.lastInterruptedUtterance = null;

    let fullReply = "";
    try {
      fullReply = await this.deps.llm.streamReply(
        {
          role: "opponent",
          scenarioId: session.scenarioId,
          history: session.turns,
          callerUtterance,
          lastOpponentLine: session.lastOpponentLine,
          interruptedUtterance: interruptedContext,
          metrics: session.metrics,
        },
        (token) => {
          if (controller.signal.aborted || epoch !== this.streamEpoch) return;
          this.send({ type: "text", token, last: false });
        },
        controller.signal
      );

      if (controller.signal.aborted || epoch !== this.streamEpoch) return;
      this.send({ type: "text", token: "", last: true });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        // Interrupted mid-stream: record partial interrupted turn if any text was emitted
        if (fullReply.trim().length > 0) {
          await this.recordTurn("opponent", fullReply.trim(), true);
        }
        return;
      }
      const fallback = "Give me a concrete number I can actually take to my manager.";
      fullReply = fallback;
      this.sendSpokenText(fallback);
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }

    if (!fullReply) return;

    session.lastOpponentLine = fullReply;
    const concessionUpdate = updateMetricsForOpponentTurn(
      session.metrics,
      session.scenarioId,
      fullReply
    );
    session.metrics = concessionUpdate.metrics;

    await this.recordTurn("opponent", fullReply);
  }

  private async streamCoachTurn(callerQuestion?: string, prefix = ""): Promise<void> {
    const session = this.ensureSession();
    if (!session.scenarioId) return;

    const controller = new AbortController();
    this.activeAbortController = controller;
    const epoch = this.streamEpoch;

    let fullReply = "";
    try {
      fullReply = await this.deps.llm.streamReply(
        {
          role: "coach",
          scenarioId: session.scenarioId,
          history: session.turns,
          callerUtterance: callerQuestion,
          lastOpponentLine: session.lastOpponentLine,
          metrics: session.metrics,
        },
        (token) => {
          if (!this.isCoachStreamLive(controller, epoch)) return;
          this.send({ type: "text", token, last: false });
        },
        controller.signal
      );

      if (!this.isCoachStreamLive(controller, epoch)) {
        // Unfrozen (or otherwise superseded) while the Coach was answering: drop the stale reply.
        return;
      }

      const suffix = " Press 0 whenever you are ready to unfreeze.";
      this.send({ type: "text", token: suffix, last: true });
      fullReply = `${prefix}${fullReply}${suffix}`.trim();
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        return;
      }
      if (!this.isCoachStreamLive(controller, epoch)) return;
      const fallback = `${prefix}Hold your ground, restate your target number calmly, and press 0 to unfreeze.`;
      fullReply = fallback;
      this.sendSpokenText(fallback);
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }

    if (fullReply) {
      await this.recordTurn("coach", fullReply);
    }
  }

  private abortActiveStream(): void {
    this.streamEpoch += 1;
    this.speechBuffer = "";
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }

  /** True when `controller` is still the live stream and the scene is still frozen for the Coach. */
  private isCoachStreamLive(controller: AbortController, epoch: number): boolean {
    return (
      !controller.signal.aborted &&
      epoch === this.streamEpoch &&
      this.activeAbortController === controller &&
      this.session?.phase === "frozen_coach"
    );
  }

  private async setPhase(phase: CallPhase): Promise<void> {
    const session = this.ensureSession();
    session.phase = phase;
    await this.deps.repo.saveSession(session);
    this.deps.dashboard.broadcast({
      type: "phase_changed",
      callSid: session.callSid,
      phase: session.phase,
      scenarioId: session.scenarioId,
      metrics: structuredClone(session.metrics),
    });
  }

  private async recordTurn(
    speaker: SpeakerRole,
    text: string,
    interrupted = false
  ): Promise<void> {
    const session = this.ensureSession();
    const turn: TurnRecord = {
      id: crypto.randomUUID(),
      callSid: session.callSid,
      speaker,
      phase: session.phase,
      text,
      interrupted,
      createdAt: new Date().toISOString(),
    };

    session.turns.push(turn);
    await this.deps.repo.saveSession(session);
    await this.deps.repo.appendTurn(turn);

    this.deps.dashboard.broadcast({
      type: "turn",
      callSid: session.callSid,
      turn,
      metrics: structuredClone(session.metrics),
    });
  }

  private sendSpokenText(text: string): void {
    this.send({ type: "text", token: text, last: true });
  }

  private send(message: TwilioOutboundMessage): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (message.type === "text") {
      // Buffer spoken text so numbers split across streamed tokens ("3," + "200") are
      // normalized as a whole into spoken English before reaching ElevenLabs TTS.
      this.speechBuffer += message.token || "";
      if (!message.last) {
        const cut = this.safeFlushIndex(this.speechBuffer);
        if (cut > 0) {
          const emit = this.speechBuffer.slice(0, cut);
          this.speechBuffer = this.speechBuffer.slice(cut);
          this.ws.send(JSON.stringify({ ...message, token: normalizeForSpeech(emit), last: false }));
        }
        return;
      }
      const emit = this.speechBuffer;
      this.speechBuffer = "";
      this.ws.send(JSON.stringify({ ...message, token: normalizeForSpeech(emit), last: true }));
      return;
    }
    this.ws.send(JSON.stringify(message));
  }

  /** Index up to which buffered text can be flushed without splitting a number/amount. */
  private safeFlushIndex(buffer: string): number {
    // Hold back a trailing fragment that could still grow into a number, amount or "dollars".
    const m = /(?:\$?\d[\d,.]*\s*(?:d(?:o(?:l(?:l(?:a(?:r(?:s)?)?)?)?)?)?)?|\$|\b[dD])$/.exec(buffer);
    return m ? m.index : buffer.length;
  }

  private ensureSession(): SessionRecord {
    if (!this.session) {
      this.session = {
        callSid: `SIM-${crypto.randomUUID().slice(0, 8)}`,
        sessionId: `SES-${crypto.randomUUID().slice(0, 8)}`,
        fromNumber: "Unknown Caller",
        toNumber: "Freeze-Frame Negotiator",
        scenarioId: null,
        phase: "onboarding",
        metrics: createInitialMetrics(),
        lastOpponentLine: "",
        lastInterruptedUtterance: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        scorecard: null,
        turns: [],
      };
    }
    return this.session;
  }
}
