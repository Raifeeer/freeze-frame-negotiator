import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, resolveEffectiveLlmMode, resolveEffectiveLlmProvider } from "../src/config.js";
import {
  AnthropicSseParser,
  AnthropicStreamingClient,
  createLlmClient,
  FallbackLlmClient,
  LlmClient,
  LlmStreamRequest,
  toAnthropicConversation,
} from "../src/llm.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LLM provider priority", () => {
  it("prefers Anthropic over DeepSeek", () => {
    const cfg = loadConfig({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d" });
    expect(resolveEffectiveLlmProvider(cfg)).toBe("anthropic");
    expect(resolveEffectiveLlmMode(cfg)).toBe("live");
    expect(cfg.anthropicModel).toBe("claude-haiku-5-5");
    expect(cfg.anthropicBaseUrl).toBe("https://api.anthropic.com");
  });

  it("uses DeepSeek when only DeepSeek key is set", () => {
    const cfg = loadConfig({ DEEPSEEK_API_KEY: "d" });
    expect(resolveEffectiveLlmProvider(cfg)).toBe("deepseek");
    expect(resolveEffectiveLlmMode(cfg)).toBe("live");
  });

  it("falls back to mock when no key is set", () => {
    const cfg = loadConfig({});
    expect(resolveEffectiveLlmProvider(cfg)).toBe("mock");
    expect(resolveEffectiveLlmMode(cfg)).toBe("mock");
    expect(createLlmClient(cfg).mode).toBe("mock");
  });

  it("LLM_MODE=mock forces mock even with keys", () => {
    const cfg = loadConfig({ LLM_MODE: "mock", ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d" });
    expect(resolveEffectiveLlmProvider(cfg)).toBe("mock");
    expect(resolveEffectiveLlmMode(cfg)).toBe("mock");
  });

  it("LLM_MODE=live is live with only an Anthropic key", () => {
    const cfg = loadConfig({ LLM_MODE: "live", ANTHROPIC_API_KEY: "a" });
    expect(resolveEffectiveLlmMode(cfg)).toBe("live");
    expect(createLlmClient(cfg).mode).toBe("live");
  });
});

describe("Anthropic SSE parser", () => {
  const stream =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0}\n\n' +
    'event: ping\ndata: {"type": "ping"}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hold "}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"at 2,200."}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';

  it("extracts text_delta tokens from whole events", () => {
    const p = new AnthropicSseParser();
    expect(p.push(stream)).toEqual(["Hold ", "at 2,200."]);
    expect(p.stopped).toBe(true);
  });

  it("handles fragments split at arbitrary byte boundaries", () => {
    const p = new AnthropicSseParser();
    const out: string[] = [];
    for (let i = 0; i < stream.length; i += 7) {
      out.push(...p.push(stream.slice(i, i + 7)));
    }
    out.push(...p.flush());
    expect(out.join("")).toBe("Hold at 2,200.");
    expect(p.stopped).toBe(true);
  });

  it("handles CRLF line endings and a trailing line without newline", () => {
    const p = new AnthropicSseParser();
    const out = p.push(
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"A"}}\r\n\r\n' +
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"B"}}'
    );
    out.push(...p.flush());
    expect(out).toEqual(["A", "B"]);
  });

  it("streams Anthropic replies end-to-end with the right request shape", async () => {
    const enc = new TextEncoder();
    const bytes = enc.encode(stream);
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("claude-haiku-5-5");
      expect(body.stream).toBe(true);
      expect(body).not.toHaveProperty("temperature");
      expect(body.system).toContain("Marcus Vance");
      expect(body.messages[0].role).toBe("user");
      expect((init.headers as Record<string, string>)["anthropic-version"]).toBe("2023-06-01");
      const rs = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 11) controller.enqueue(bytes.slice(i, i + 11));
          controller.close();
        },
      });
      return new Response(rs, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new AnthropicStreamingClient("k", "https://api.anthropic.com", "claude-haiku-5-5");
    const tokens: string[] = [];
    const reply = await client.streamReply(req(), (t) => tokens.push(t), new AbortController().signal);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.anthropic.com/v1/messages");
    expect(tokens).toEqual(["Hold ", "at 2,200."]);
    expect(reply).toBe("Hold at 2,200.");
  });

  it("propagates abort immediately", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const rs = new ReadableStream<Uint8Array>({
          start(c) {
            init.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        });
        return new Response(rs, { status: 200 });
      })
    );
    const client = new AnthropicStreamingClient("k", "https://api.anthropic.com", "m");
    const p = client.streamReply(req(), () => {}, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

  it("includes a short snippet of the API error body in thrown errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "`temperature` is deprecated for this model." } }) + "x".repeat(500), { status: 400 })
      )
    );
    const client = new AnthropicStreamingClient("k", "https://api.anthropic.com", "claude-haiku-5-5");
    await expect(client.streamReply(req(), () => {}, new AbortController().signal)).rejects.toThrow(/Anthropic API error: HTTP 400 - .*temperature.*deprecated/);
    await client.streamReply(req(), () => {}, new AbortController().signal).catch((e: Error) => {
      expect(e.message.length).toBeLessThan(260);
    });
  });

describe("Anthropic message normalization", () => {
  it("pulls system out and keeps alternating roles", () => {
    const r = toAnthropicConversation([
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "ok" },
    ]);
    expect(r.system).toBe("S");
    expect(r.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it("merges consecutive same-role turns", () => {
    const r = toAnthropicConversation([
      { role: "user", content: "a" },
      { role: "user", content: "b" },
      { role: "assistant", content: "c" },
      { role: "assistant", content: "d" },
    ]);
    expect(r.messages).toEqual([
      { role: "user", content: "a\nb" },
      { role: "assistant", content: "c\nd" },
    ]);
  });

  it("prepends a user turn when the conversation starts with the assistant", () => {
    const r = toAnthropicConversation([
      { role: "system", content: "S" },
      { role: "assistant", content: "opening line" },
      { role: "user", content: "reply" },
    ]);
    expect(r.messages[0].role).toBe("user");
    for (let i = 1; i < r.messages.length; i++) {
      expect(r.messages[i].role).not.toBe(r.messages[i - 1].role);
    }
  });

  it("never returns an empty messages array", () => {
    const r = toAnthropicConversation([{ role: "system", content: "S" }]);
    expect(r.messages.length).toBe(1);
    expect(r.messages[0].role).toBe("user");
  });
});

describe("provider fallback", () => {
  const failing = (emitFirst?: string): LlmClient => ({
    mode: "live",
    async streamReply(_r, onToken) {
      if (emitFirst) onToken(emitFirst);
      throw new Error("HTTP 529");
    },
  });
  const fixed = (text: string): LlmClient => ({
    mode: "live",
    async streamReply(_r, onToken) {
      onToken(text);
      return text;
    },
  });

  it("falls back to the next provider when the first fails before any token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = new FallbackLlmClient([failing(), fixed("deepseek reply")]);
    const tokens: string[] = [];
    const reply = await client.streamReply(req(), (t) => tokens.push(t), new AbortController().signal);
    expect(reply).toBe("deepseek reply");
    expect(tokens).toEqual(["deepseek reply"]);
    warn.mockRestore();
  });

  it("keeps a partial reply instead of duplicating speech when failure happens mid-stream", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = new FallbackLlmClient([failing("partial "), fixed("other")]);
    const tokens: string[] = [];
    const reply = await client.streamReply(req(), (t) => tokens.push(t), new AbortController().signal);
    expect(reply).toBe("partial");
    expect(tokens).toEqual(["partial "]);
    warn.mockRestore();
  });

  it("does not fall back on abort", async () => {
    const aborting: LlmClient = {
      mode: "live",
      async streamReply() {
        throw new DOMException("Stream aborted", "AbortError");
      },
    };
    const next = vi.fn(fixed("x").streamReply);
    const client = new FallbackLlmClient([aborting, { mode: "live", streamReply: next }]);
    await expect(
      client.streamReply(req(), () => {}, new AbortController().signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(next).not.toHaveBeenCalled();
  });
});

function req(): LlmStreamRequest {
  return {
    role: "opponent",
    scenarioId: "rent",
    history: [],
    callerUtterance: "I want a lower rent.",
    lastOpponentLine: "",
    metrics: {
      leverageScore: 50,
      concessionsWon: 0,
      estimatedAnnualSavingsUsd: 0,
    } as unknown as LlmStreamRequest["metrics"],
  };
}

describe("Claude Haiku 5.5 streaming compatibility", () => {
  it("defaults to claude-haiku-5-5", () => {
    expect(loadConfig({}).anthropicModel).toBe("claude-haiku-5-5");
  });

  it("ignores thinking_delta / signature_delta and only speaks text_delta", () => {
    const p = new AnthropicSseParser();
    const s =
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me plan"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Rent stays."}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    expect(p.push(s)).toEqual(["Rent stays."]);
    expect(p.stopped).toBe(true);
  });
});

describe("empty Coach reply fix (Claude Haiku 5.5 adaptive thinking)", () => {
  const coachThinkingOnlyStream =
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"output_tokens":4}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":220,"output_tokens_details":{"thinking_tokens":220}}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const textStream = (text: string) =>
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    "event: content_block_delta\ndata: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) + "\n\n" +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const sseResponse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  const coachReq = (): LlmStreamRequest => ({ ...req(), role: "coach", callerUtterance: undefined });

  it("disables thinking on Anthropic requests for coach and opponent", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return sseResponse(textStream("Hold at 2,200."));
    }));
    const client = new AnthropicStreamingClient("k", "https://api.anthropic.com", "claude-haiku-5-5");
    await client.streamReply(coachReq(), () => {}, new AbortController().signal);
    await client.streamReply(req(), () => {}, new AbortController().signal);
    expect(bodies).toHaveLength(2);
    for (const b of bodies) {
      expect(b.thinking).toEqual({ type: "disabled" });
      expect(b).not.toHaveProperty("temperature");
    }
  });

  it("reproduces the thinking-only stream as an empty Anthropic reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(coachThinkingOnlyStream)));
    const client = new AnthropicStreamingClient("k", "https://api.anthropic.com", "claude-haiku-5-5");
    const tokens: string[] = [];
    const reply = await client.streamReply(coachReq(), (t) => tokens.push(t), new AbortController().signal);
    expect(reply).toBe("");
    expect(tokens).toEqual([]);
  });

  const empty = (text = ""): LlmClient => ({
    mode: "live",
    async streamReply(_r, onToken) {
      if (text) onToken(text);
      return text;
    },
  });
  const fixed = (text: string): LlmClient => ({
    mode: "live",
    async streamReply(_r, onToken) {
      onToken(text);
      return text;
    },
  });

  it("falls back to the next provider when a provider returns an empty reply", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = new FallbackLlmClient([empty(), fixed("DeepSeek coach advice.")]);
    const tokens: string[] = [];
    const reply = await client.streamReply(coachReq(), (t) => tokens.push(t), new AbortController().signal);
    expect(reply).toBe("DeepSeek coach advice.");
    expect(tokens).toEqual(["DeepSeek coach advice."]);
    warn.mockRestore();
  });

  it("treats a whitespace-only reply as empty and falls back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = new FallbackLlmClient([empty("   \n "), fixed("Mock coach advice.")]);
    const reply = await client.streamReply(coachReq(), () => {}, new AbortController().signal);
    expect(reply).toBe("Mock coach advice.");
    warn.mockRestore();
  });

  it("throws when every provider returns empty so the engine speaks its safe fallback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = new FallbackLlmClient([empty(), empty(" ")]);
    await expect(client.streamReply(coachReq(), () => {}, new AbortController().signal)).rejects.toThrow(/empty reply/);
    warn.mockRestore();
  });

  it("does not fall back when an empty reply comes back after an abort", async () => {
    const controller = new AbortController();
    const abortingEmpty: LlmClient = {
      mode: "live",
      async streamReply() {
        controller.abort();
        return "";
      },
    };
    const next = vi.fn(fixed("x").streamReply);
    const client = new FallbackLlmClient([abortingEmpty, { mode: "live", streamReply: next }]);
    await expect(client.streamReply(coachReq(), () => {}, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(next).not.toHaveBeenCalled();
  });

  it("Anthropic thinking-only Coach stream falls through to DeepSeek via the chain", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("anthropic")) return sseResponse(coachThinkingOnlyStream);
      const ds = 'data: {"choices":[{"delta":{"content":"Anchor at twenty-two hundred."}}]}\n\n' + "data: [DONE]\n\n";
      return sseResponse(ds);
    }));
    const client = createLlmClient(loadConfig({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d" }), { mockDelayMs: 0 });
    const tokens: string[] = [];
    const reply = await client.streamReply(coachReq(), (t) => tokens.push(t), new AbortController().signal);
    expect(reply).toBe("Anchor at twenty-two hundred.");
    expect(tokens.join("")).toBe("Anchor at twenty-two hundred.");
    warn.mockRestore();
  });
});
