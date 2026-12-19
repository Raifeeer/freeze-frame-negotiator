import crypto from "node:crypto";
import { PublicSessionSummary, Scorecard, SessionRecord, SessionSource } from "./types.js";

/**
 * Masks any phone number down to its last 4 digits (e.g. "+12692413421" -> "***-***-3421").
 * Preserves descriptive non-phone labels such as "Browser Simulator" or "Freeze-Frame Negotiator".
 */
export function maskPhoneNumber(raw: string | null | undefined): string {
  if (!raw) return "Unknown";
  const trimmed = raw.trim();
  if (!trimmed) return "Unknown";

  const digits = trimmed.replace(/\D/g, "");
  const hasLetters = /[a-zA-Z]/.test(trimmed);

  // Non-phone descriptive label (e.g. "Browser Simulator", "Unknown Caller")
  if (hasLetters && digits.length < 4) {
    return trimmed;
  }

  if (digits.length >= 4) {
    return `***-***-${digits.slice(-4)}`;
  }

  return "***";
}

/**
 * Redacts long Twilio CallSids for public display while keeping short/simulator IDs readable.
 */
export function maskCallSid(callSid: string | null | undefined): string {
  if (!callSid) return "UNKNOWN";
  const trimmed = callSid.trim();
  if (trimmed.startsWith("SIM-")) return trimmed;
  if (trimmed.length > 10) {
    return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
  }
  return trimmed;
}

export function inferSessionSource(session: Pick<SessionRecord, "callSid" | "source" | "fromNumber">): SessionSource {
  if (session.source) return session.source;
  if (session.callSid.startsWith("SIM-") || session.fromNumber === "Browser Simulator") {
    return "simulator";
  }
  return "twilio";
}

export function sanitizeScorecard(scorecard: Scorecard | null): Scorecard | null {
  if (!scorecard) return null;
  return {
    ...structuredClone(scorecard),
    callSid: maskCallSid(scorecard.callSid),
  };
}

/**
 * Converts a full internal SessionRecord into a privacy-safe public summary:
 * - Masks phone numbers to last 4 digits
 * - Masks long Twilio CallSids
 * - Strips full verbatim transcript turns and raw utterance fields
 */
export function toPublicSessionSummary(session: SessionRecord): PublicSessionSummary {
  return {
    callSid: maskCallSid(session.callSid),
    source: inferSessionSource(session),
    fromNumber: maskPhoneNumber(session.fromNumber),
    toNumber: maskPhoneNumber(session.toNumber),
    scenarioId: session.scenarioId,
    phase: session.phase,
    metrics: structuredClone(session.metrics),
    turnCount: Array.isArray(session.turns) ? session.turns.length : 0,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    scorecard: sanitizeScorecard(session.scorecard),
  };
}

export interface WsTokenPayload {
  cid: string; // CallSid or "*" if unknown at TwiML time
  exp: number; // epoch ms
}

export function createWsToken(
  secret: string,
  callSid: string | null | undefined,
  ttlMs = 10 * 60 * 1000,
  nowMs = Date.now()
): string {
  const payload: WsTokenPayload = {
    cid: callSid && callSid.trim() ? callSid.trim() : "*",
    exp: nowMs + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyWsToken(
  secret: string,
  token: string | null | undefined,
  nowMs = Date.now()
): { valid: boolean; callSid: string | null; reason?: string } {
  if (!secret || !token) {
    return { valid: false, callSid: null, reason: "missing_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, callSid: null, reason: "malformed_token" };
  }
  const [encoded, sig] = parts;
  if (!encoded || !sig) {
    return { valid: false, callSid: null, reason: "malformed_token" };
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const actualBuf = Buffer.from(sig, "utf8");
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, callSid: null, reason: "invalid_signature" };
  }

  let parsed: WsTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as WsTokenPayload;
  } catch {
    return { valid: false, callSid: null, reason: "invalid_payload" };
  }

  if (typeof parsed.exp !== "number" || typeof parsed.cid !== "string") {
    return { valid: false, callSid: null, reason: "invalid_payload" };
  }

  if (parsed.exp <= nowMs) {
    return { valid: false, callSid: null, reason: "expired_token" };
  }

  return {
    valid: true,
    callSid: parsed.cid === "*" ? null : parsed.cid,
  };
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  allow(key: string, nowMs = Date.now()): boolean {
    if (this.buckets.size > 2000) {
      for (const [k, b] of this.buckets) {
        if (b.resetAt <= nowMs) this.buckets.delete(k);
      }
    }

    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      this.buckets.set(key, { count: 1, resetAt: nowMs + this.windowMs });
      return true;
    }

    if (bucket.count >= this.maxRequests) {
      return false;
    }

    bucket.count += 1;
    return true;
  }
}
