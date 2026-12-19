import dotenv from "dotenv";

dotenv.config();

export interface AppConfig {
  port: number;
  publicHost: string | null;
  deepseekApiKey: string | null;
  deepseekBaseUrl: string;
  deepseekModel: string;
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
    llmMode,
    opponentVoice: env.OPPONENT_VOICE || "UgBBYS2sOqTuMpoF3BR0",
    coachVoice: env.COACH_VOICE || "onwK4e9ZLuTAKqWW03F9",
    twilioValidateSignature: env.TWILIO_VALIDATE_SIGNATURE === "true",
    twilioAuthToken: env.TWILIO_AUTH_TOKEN?.trim() || null,
    databaseUrl: env.DATABASE_URL?.trim() || null,
  };
}

export function resolveEffectiveLlmMode(config: AppConfig): "live" | "mock" {
  if (config.llmMode === "mock") return "mock";
  if (config.llmMode === "live") return config.deepseekApiKey ? "live" : "mock";
  return config.deepseekApiKey ? "live" : "mock";
}
