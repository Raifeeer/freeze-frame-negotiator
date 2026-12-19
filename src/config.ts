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
  opponentVoice: string;
  coachVoice: string;
  twilioValidateSignature: boolean;
  twilioAuthToken: string | null;
  databaseUrl: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawMode = (env.LLM_MODE || "auto").toLowerCase();
  const llmMode: "auto" | "live" | "mock" =
    rawMode === "live" || rawMode === "mock" ? rawMode : "auto";

  return {
    port: Number.parseInt(env.PORT || "3000", 10) || 3000,
    publicHost: env.PUBLIC_HOST?.trim() || null,
    deepseekApiKey: env.DEEPSEEK_API_KEY?.trim() || null,
    deepseekBaseUrl: (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, ""),
    deepseekModel: env.DEEPSEEK_MODEL || "deepseek-chat",
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || null,
    anthropicBaseUrl: (env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
    anthropicModel: env.ANTHROPIC_MODEL?.trim() || "claude-haiku-4-5-20251001",
    llmMode,
    opponentVoice: env.OPPONENT_VOICE || "UgBBYS2sOqTuMpoF3BR0",
    coachVoice: env.COACH_VOICE || "onwK4e9ZLuTAKqWW03F9",
    twilioValidateSignature: env.TWILIO_VALIDATE_SIGNATURE === "true",
    twilioAuthToken: env.TWILIO_AUTH_TOKEN?.trim() || null,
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
