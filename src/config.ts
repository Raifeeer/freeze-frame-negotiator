import crypto from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

export type LlmProvider = "anthropic" | "deepseek" | "mock";

export interface AppConfig {
  port: number;
  publicHost: string | null;
  deepseekApiKey: string | null;
  deepseekBaseUrl: string;
  deepseekModel: string;
  anthropicApiKey: string | null;
  anthropicBaseUrl: string;
  anthropicModel: string;
  llmMode: "auto" | "live" | "mock";
  llmFirstTokenTimeoutMs: number;
  llmTotalTimeoutMs: number;
  opponentVoice: string;
  coachVoice: string;
  twilioValidateSignature: boolean;
  twilioAuthToken: string | null;
  wsAuthSecret: string;
  databaseUrl: string | null;
}

const EPHEMERAL_BOOT_SECRET = crypto.randomBytes(32).toString("hex");

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawMode = (env.LLM_MODE || "auto").toLowerCase();
  const llmMode: "auto" | "live" | "mock" =
    rawMode === "live" || rawMode === "mock" ? rawMode : "auto";

  const twilioAuthToken = env.TWILIO_AUTH_TOKEN?.trim() || null;
  const rawValidate = env.TWILIO_VALIDATE_SIGNATURE?.trim().toLowerCase();
  const twilioValidateSignature =
    rawValidate === "false"
      ? false
      : rawValidate === "true" || Boolean(twilioAuthToken);

  const wsAuthSecret =
    env.WS_AUTH_SECRET?.trim() || twilioAuthToken || EPHEMERAL_BOOT_SECRET;

  return {
    port: Number.parseInt(env.PORT || "3000", 10) || 3000,
    publicHost: env.PUBLIC_HOST?.trim() || null,
    deepseekApiKey: env.DEEPSEEK_API_KEY?.trim() || null,
    deepseekBaseUrl: (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, ""),
    deepseekModel: env.DEEPSEEK_MODEL || "deepseek-chat",
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || null,
    anthropicBaseUrl: (env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
    anthropicModel: env.ANTHROPIC_MODEL?.trim() || "claude-haiku-5-5",
    llmMode,
    llmFirstTokenTimeoutMs: parsePositiveInt(env.LLM_FIRST_TOKEN_TIMEOUT_MS, 7000),
    llmTotalTimeoutMs: parsePositiveInt(env.LLM_TOTAL_TIMEOUT_MS, 20000),
    opponentVoice: env.OPPONENT_VOICE || "UgBBYS2sOqTuMpoF3BR0",
    coachVoice: env.COACH_VOICE || "onwK4e9ZLuTAKqWW03F9",
    twilioValidateSignature,
    twilioAuthToken,
    wsAuthSecret,
    databaseUrl: env.DATABASE_URL?.trim() || null,
  };
}

/**
 * Provider priority: LLM_MODE=mock forces mock; otherwise Anthropic (Claude Haiku,
 * lowest latency for live voice) > DeepSeek > deterministic mock.
 */
export function resolveEffectiveLlmProvider(
  config: Pick<AppConfig, "llmMode" | "anthropicApiKey" | "deepseekApiKey">
): LlmProvider {
  if (config.llmMode === "mock") return "mock";
  if (config.anthropicApiKey) return "anthropic";
  if (config.deepseekApiKey) return "deepseek";
  return "mock";
}

export function resolveEffectiveLlmMode(
  config: Pick<AppConfig, "llmMode" | "anthropicApiKey" | "deepseekApiKey">
): "live" | "mock" {
  return resolveEffectiveLlmProvider(config) !== "mock" ? "live" : "mock";
}
