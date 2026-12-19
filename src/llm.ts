import { AppConfig, LlmProvider, resolveEffectiveLlmProvider } from "./config.js";
import { SCENARIOS } from "./scenarios.js";
import { NegotiationMetrics, ScenarioId, TurnRecord } from "./types.js";

export interface LlmStreamRequest {
  role: "opponent" | "coach";
  scenarioId: ScenarioId;
  history: TurnRecord[];
  callerUtterance?: string;
  lastOpponentLine: string;
  interruptedUtterance?: string | null;
  metrics: NegotiationMetrics;
}

export interface LlmClient {
  readonly mode: "live" | "mock";
  streamReply(
    request: LlmStreamRequest,
    onToken: (token: string) => void,
    signal: AbortSignal
  ): Promise<string>;
}

export interface LlmTimeoutOptions {
  firstTokenTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 7000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 20000;

interface TimeoutHandle {
  signal: AbortSignal;
  markFirstToken(): void;
  getTimeoutReason(): "first_token" | "total" | null;
  cleanup(): void;
}

function createTimeoutController(
  parentSignal: AbortSignal,
  firstTokenTimeoutMs = DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS
): TimeoutHandle {
  const controller = new AbortController();
  let timeoutReason: "first_token" | "total" | null = null;
  let firstTokenReceived = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason ?? new DOMException("Stream aborted", "AbortError"));
  };

  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  let firstTokenTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    if (!firstTokenReceived && !parentSignal.aborted) {
      timeoutReason = "first_token";
      controller.abort(new Error(`LLM first-token timeout after ${firstTokenTimeoutMs}ms`));
    }
  }, firstTokenTimeoutMs);

  let totalTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    if (!parentSignal.aborted) {
      timeoutReason = "total";
      controller.abort(new Error(`LLM total request timeout after ${totalTimeoutMs}ms`));
    }
  }, totalTimeoutMs);

  return {
    signal: controller.signal,
    markFirstToken() {
      firstTokenReceived = true;
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      }
    },
    getTimeoutReason() {
      return timeoutReason;
    },
    cleanup() {
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

export function buildMessages(req: LlmStreamRequest): ChatMessage[] {
  const scenario = SCENARIOS[req.scenarioId];

  if (req.role === "coach") {
    const recentNegotiation = req.history
      .filter(
        (t) =>
          (t.speaker === "caller" || t.speaker === "opponent") &&
          t.phase === "negotiating"
      )
      .slice(-6)
      .map((t) => `${t.speaker === "caller" ? "Caller" : scenario.opponentName}: ${t.text}`)
      .join("\n");

    const userContext = [
      `Current leverage score: ${req.metrics.leverageScore}/100.`,
      `Estimated annual savings so far: $${req.metrics.estimatedAnnualSavingsUsd}.`,
      `Opponent's exact last line: "${req.lastOpponentLine || scenario.openingLine}"`,
      recentNegotiation ? `Recent exchange:\n${recentNegotiation}` : "",
      req.callerUtterance
        ? `Caller asks Coach while frozen: "${req.callerUtterance}"`
        : "Caller just pressed 0 to freeze the scene. Give an immediate 1-2 sentence tactical counter-move they can say word-for-word when they press 0 to unfreeze.",
    ]
      .filter(Boolean)
      .join("\n\n");

    return [
      { role: "system", content: scenario.coachSystemPrompt },
      { role: "user", content: userContext },
    ];
  }

  // Opponent role
  const systemExtras: string[] = [scenario.opponentSystemPrompt];
  if (req.interruptedUtterance) {
    systemExtras.push(
      `IMPORTANT: The caller just interrupted you mid-sentence right after you said "${req.interruptedUtterance}". React naturally to being cut off, stay in character, and respond to what they just said.`
    );
  }
  systemExtras.push(
    `Current caller leverage score is ${req.metrics.leverageScore}/100. If their leverage is 65 or higher and they make a specific, well-reasoned ask, begin granting realistic concessions.`
  );

  const messages: ChatMessage[] = [{ role: "system", content: systemExtras.join(" ") }];

  // Strictly isolate Coach phase: Opponent ONLY sees turns recorded during "negotiating".
  // Caller questions to Coach, Coach replies, and unfreeze utterances are NEVER visible to Opponent.
  const negotiationTurns = req.history
    .filter(
      (t) =>
        (t.speaker === "caller" || t.speaker === "opponent") &&
        t.phase === "negotiating"
    )
    .slice(-12);

  for (const turn of negotiationTurns) {
    messages.push({
      role: turn.speaker === "caller" ? "user" : "assistant",
      content: turn.text,
    });
  }

  if (req.callerUtterance) {
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.role !== "user" || lastMsg.content !== req.callerUtterance) {
      messages.push({ role: "user", content: req.callerUtterance });
    }
  }

  return messages;
}

export class DeepSeekStreamingClient implements LlmClient {
  public readonly mode = "live" as const;
  private readonly firstTokenTimeoutMs: number;
  private readonly totalTimeoutMs: number;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
    options?: LlmTimeoutOptions
  ) {
    this.firstTokenTimeoutMs = options?.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS;
    this.totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  }

  async streamReply(
    request: LlmStreamRequest,
    onToken: (token: string) => void,
    signal: AbortSignal
  ): Promise<string> {
    const messages = buildMessages(request);
    const timeout = createTimeoutController(signal, this.firstTokenTimeoutMs, this.totalTimeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          stream: true,
          temperature: request.role === "coach" ? 0.5 : 0.75,
          max_tokens: request.role === "coach" ? 95 : 140,
        }),
        signal: timeout.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`DeepSeek API error: HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let fullText = "";

      const processLines = (lines: string[]) => {
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, "").trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;

          try {
            const parsed = JSON.parse(payload);
            const delta: string | undefined = parsed?.choices?.[0]?.delta?.content;
            if (delta) {
              timeout.markFirstToken();
              fullText += delta;
              onToken(delta);
            }
          } catch {
            // Ignore partial JSON frames
          }
        }
      };

      try {
        while (true) {
          if (signal.aborted) {
            throw new DOMException("Stream aborted", "AbortError");
          }
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          processLines(lines);
        }
        // Flush any remaining UTF-8 bytes and trailing SSE line
        buffer += decoder.decode();
        if (buffer.trim()) {
          processLines(buffer.split("\n"));
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        reader.releaseLock();
      }

      return fullText.trim();
    } catch (err) {
      if (signal.aborted) {
        throw new DOMException("Stream aborted", "AbortError");
      }
      const reason = timeout.getTimeoutReason();
      if (reason === "first_token") {
        throw new Error(`DeepSeek first-token timeout after ${this.firstTokenTimeoutMs}ms`);
      }
      if (reason === "total") {
        throw new Error(`DeepSeek total request timeout after ${this.totalTimeoutMs}ms`);
      }
      throw err;
    } finally {
      timeout.cleanup();
    }
  }
}

export class MockNegotiationClient implements LlmClient {
  public readonly mode = "mock" as const;

  constructor(private readonly chunkDelayMs = 4) {}

  async streamReply(
    request: LlmStreamRequest,
    onToken: (token: string) => void,
    signal: AbortSignal
  ): Promise<string> {
    const reply = this.generateDeterministicReply(request);
    const words = reply.split(/(\s+)/).filter((w) => w.length > 0);
    let emitted = "";

    for (const chunk of words) {
      if (signal.aborted) {
        throw new DOMException("Stream aborted", "AbortError");
      }
      emitted += chunk;
      onToken(chunk);
      if (this.chunkDelayMs > 0) {
        await sleep(this.chunkDelayMs, signal);
      }
    }

    return emitted.trim();
  }

  private generateDeterministicReply(req: LlmStreamRequest): string {
    const utterance = (req.callerUtterance || "").toLowerCase();
    const interruptedPrefix = req.interruptedUtterance
      ? "Hold on—you cut me off there, but alright, I hear you. "
      : "";

    if (req.role === "coach") {
      if (req.scenarioId === "rent") {
        if (req.callerUtterance) {
          return "Anchor at twenty-two hundred flat for an eighteen-month lease and remind Marcus that one month of vacancy costs him twenty-two hundred dollars plus turnover fees.";
        }
        return "Marcus is bluffing on market comps. When you unfreeze, say: I have paid on time every month and comparable units down the street are twenty-one fifty—hold my rent at twenty-two hundred flat or I start touring this weekend.";
      }
      if (req.scenarioId === "salary") {
        if (req.callerUtterance) {
          return "Do not accept a vague six-month promise. Ask Claire for an off-cycle re-level to one twenty-eight thousand or a written five thousand dollar retention bonus with a ninety-day review.";
        }
        return "Frozen bands are a policy shield, not a hard ceiling. Counter with your quantified revenue impact and ask for a re-level to one thirty thousand, or a five thousand dollar retention bonus today.";
      }
      // cancel
      if (req.callerUtterance) {
        return "Refuse any new contract. Say calmly: I do not consent to a renewal—waive the one eighty fee, cancel effective today, and give me my confirmation code.";
      }
      return "Derek is stalling to lock you into a new term. Unfreeze and say firmly: I am not interested in loyalty bundles—waive the one eighty early termination fee, close my account effective today, and read me the confirmation number.";
    }

    // Opponent deterministic responses
    const strongMove =
      req.metrics.leverageScore >= 58 ||
      /(comp|vacancy|move out|walk away|offer|impact|revenue|supervisor|confirmation|waive|2,200|2200|2,150|2150|130|128|125|effective today|do not consent)/i.test(
        utterance
      );

    const veryStrongMove =
      req.metrics.leverageScore >= 68 ||
      /(18[- ]month|eighteen[- ]month|touring|written|fcc|supervisor|confirmation|re-level|competing offer)/i.test(
        utterance
      );

    if (req.scenarioId === "rent") {
      if (veryStrongMove) {
        return `${interruptedPrefix}Alright, you know your numbers and I do not want a vacant unit next month. If you sign today, I can keep your rent flat at 2,200 dollars a month and waive the 200 dollar renewal fee.`;
      }
      if (strongMove) {
        return `${interruptedPrefix}Look, you have been a solid tenant, so I can ask ownership to meet halfway at 2,325 dollars a month. That is already a hundred twenty-five off the renewal sheet—can we lock that in?`;
      }
      return `${interruptedPrefix}I hear you, but every renovated two-bedroom on this block is leasing at twenty-five hundred right now. Corporate set the renewal at twenty-four fifty and my hands are tied unless you give me a real reason to take it upstairs.`;
    }

    if (req.scenarioId === "salary") {
      if (veryStrongMove) {
        return `${interruptedPrefix}Fair point—losing you would cost us way more than the band delta. Let me take a re-level to 128,000 dollars to HR along with a 5,000 dollar retention bonus so we keep you leading the roadmap.`;
      }
      if (strongMove) {
        return `${interruptedPrefix}You did carry the Q4 launch, I will give you that. Base bands are still tight, but I could push for an off-cycle bump to 123,000 dollars or a 5,000 dollar performance bonus.`;
      }
      return `${interruptedPrefix}I really value your work, but finance locked base bands across engineering this quarter. Everyone is getting three percent right now, and we can revisit compensation in six months.`;
    }

    // cancel
    if (veryStrongMove) {
      return `${interruptedPrefix}Okay, I am noting your request on the account. I will waive the 180 dollar early termination fee and process your cancellation effective today—your confirmation code is AX-9042.`;
    }
    if (strongMove) {
      return `${interruptedPrefix}Wait, before I close the line, I can drop your rate by 50 dollars off to 99 dollars a month and waive the 180 dollar termination fee if you stay with us—how does that sound?`;
    }
    return `${interruptedPrefix}Hold on, canceling today triggers the 180 dollar early termination fee automatically. Let me check if I can add a loyalty credit so you do not lose your Premier channels.`;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Stream aborted", "AbortError"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Anthropic Messages API requires "system" outside of messages, and messages that
 * strictly alternate user/assistant starting with user. Merges consecutive same-role
 * turns and guarantees the first message is from the user.
 */
export function toAnthropicConversation(messages: ChatMessage[]): {
  system: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  for (const m of messages) {
    const content = (m.content || "").trim();
    if (!content) continue;
    if (m.role === "system") {
      systemParts.push(content);
      continue;
    }
    const role: "user" | "assistant" = m.role === "assistant" ? "assistant" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content = last.content + "\n" + content;
    } else {
      out.push({ role, content });
    }
  }

  if (out.length === 0) {
    out.push({ role: "user", content: "(The caller is on the line and waiting for your reply.)" });
  } else if (out[0].role !== "user") {
    out.unshift({ role: "user", content: "(The call begins. The caller is listening.)" });
  }

  return { system: systemParts.join("\n\n"), messages: out };
}

/**
 * Incremental parser for Anthropic SSE streams. Tolerates events split across
 * arbitrary chunk boundaries. Returns text deltas found in the completed lines.
 */
export class AnthropicSseParser {
  private buffer = "";
  public stopped = false;

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return this.parseLines(lines);
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = "";
    return rest ? this.parseLines([rest]) : [];
  }

  private parseLines(lines: string[]): string[] {
    const deltas: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, "").trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      if (parsed?.type === "content_block_delta" && parsed?.delta?.type === "text_delta") {
        const text = parsed.delta.text;
        if (typeof text === "string" && text.length > 0) deltas.push(text);
      } else if (parsed?.type === "message_stop") {
        this.stopped = true;
      } else if (parsed?.type === "error") {
        throw new Error("Anthropic API stream error: " + (parsed?.error?.type || "unknown"));
      }
    }
    return deltas;
  }
}

export class AnthropicStreamingClient implements LlmClient {
  public readonly mode = "live" as const;
  private readonly firstTokenTimeoutMs: number;
  private readonly totalTimeoutMs: number;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
    options?: LlmTimeoutOptions
  ) {
    this.firstTokenTimeoutMs = options?.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS;
    this.totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  }

  async streamReply(
    request: LlmStreamRequest,
    onToken: (token: string) => void,
    signal: AbortSignal
  ): Promise<string> {
    const { system, messages } = toAnthropicConversation(buildMessages(request));
    const timeout = createTimeoutController(signal, this.firstTokenTimeoutMs, this.totalTimeoutMs);

    try {
      const response = await fetch(this.baseUrl + "/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 220,
          system,
          messages,
          stream: true,
          // Claude Haiku 5.5 thinks adaptively by default; on the Coach prompt it can spend the
          // whole 220-token budget thinking (stop_reason max_tokens) and emit no text at all.
          // Voice replies must start speaking fast, so thinking is disabled.
          thinking: { type: "disabled" },
        }),
        signal: timeout.signal,
      });

      if (!response.ok || !response.body) {
        const detail = (await response.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
        throw new Error("Anthropic API error: HTTP " + response.status + (detail ? " - " + detail : ""));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const parser = new AnthropicSseParser();
      let fullText = "";

      const emit = (deltas: string[]) => {
        for (const delta of deltas) {
          timeout.markFirstToken();
          fullText += delta;
          onToken(delta);
        }
      };

      try {
        while (!parser.stopped) {
          if (signal.aborted) {
            throw new DOMException("Stream aborted", "AbortError");
          }
          const { value, done } = await reader.read();
          if (done) break;
          emit(parser.push(decoder.decode(value, { stream: true })));
        }
        emit(parser.push(decoder.decode()));
        emit(parser.flush());
      } finally {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        reader.releaseLock();
      }

      return fullText.trim();
    } catch (err) {
      if (signal.aborted) {
        throw new DOMException("Stream aborted", "AbortError");
      }
      const reason = timeout.getTimeoutReason();
      if (reason === "first_token") {
        throw new Error(`Anthropic first-token timeout after ${this.firstTokenTimeoutMs}ms`);
      }
      if (reason === "total") {
        throw new Error(`Anthropic total request timeout after ${this.totalTimeoutMs}ms`);
      }
      throw err;
    } finally {
      timeout.cleanup();
    }
  }
}

function isAbortError(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err as { name?: string })?.name === "AbortError";
}

/**
 * Tries LLM providers in priority order (e.g. Anthropic -> DeepSeek -> Mock).
 * Caller barge-in aborts propagate immediately without falling back; provider
 * errors or timeouts automatically fall through to the next provider.
 */
export class FallbackLlmClient implements LlmClient {
  public readonly mode: "live" | "mock";

  constructor(private readonly chain: LlmClient[]) {
    this.mode = chain.some((c) => c.mode === "live") ? "live" : "mock";
  }

  async streamReply(
    request: LlmStreamRequest,
    onToken: (token: string) => void,
    signal: AbortSignal
  ): Promise<string> {
    let lastError: unknown;
    for (let i = 0; i < this.chain.length; i++) {
      const client = this.chain[i];
      let emitted = "";
      try {
        const reply = await client.streamReply(
          request,
          (token) => {
            emitted += token;
            onToken(token);
          },
          signal
        );
        if (signal.aborted) {
          throw new DOMException("Stream aborted", "AbortError");
        }
        if (reply.trim().length === 0 && emitted.trim().length === 0) {
          throw new Error("empty reply (no spoken text)");
        }
        return reply.trim().length > 0 ? reply : emitted.trim();
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
        console.warn(
          "[llm] provider " + (i + 1) + "/" + this.chain.length + " failed: " +
            ((err as Error)?.message || String(err))
        );
        if (emitted.trim().length > 0) {
          return emitted.trim();
        }
      }
    }
    throw lastError ?? new Error("No LLM provider available");
  }
}

export function createLlmClient(config: AppConfig, options?: { mockDelayMs?: number }): LlmClient {
  const provider: LlmProvider = resolveEffectiveLlmProvider(config);
  const mock = new MockNegotiationClient(options?.mockDelayMs ?? 4);
  if (provider === "mock") return mock;

  const timeoutOptions: LlmTimeoutOptions = {
    firstTokenTimeoutMs: config.llmFirstTokenTimeoutMs,
    totalTimeoutMs: config.llmTotalTimeoutMs,
  };

  const chain: LlmClient[] = [];
  if (provider === "anthropic" && config.anthropicApiKey) {
    chain.push(
      new AnthropicStreamingClient(
        config.anthropicApiKey,
        config.anthropicBaseUrl,
        config.anthropicModel,
        timeoutOptions
      )
    );
  }
  if (config.deepseekApiKey) {
    chain.push(
      new DeepSeekStreamingClient(
        config.deepseekApiKey,
        config.deepseekBaseUrl,
        config.deepseekModel,
        timeoutOptions
      )
    );
  }
  chain.push(mock);
  return chain.length === 1 ? chain[0] : new FallbackLlmClient(chain);
}
