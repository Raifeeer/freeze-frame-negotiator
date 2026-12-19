import crypto from "node:crypto";

export interface TwimlOptions {
  wsUrl: string;
  opponentVoice: string;
  coachVoice: string;
  welcomeGreeting?: string;
}

export const DEFAULT_WELCOME_GREETING =
  "Welcome to Freeze-Frame Negotiator. Press 1 or say Rent for Rent Reduction, 2 or say Salary for Salary Raise, or 3 or say Cancel for Hostile Cancellation. At any time during your negotiation, press 0 to freeze the scene and summon your tactical coach.";

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildConversationRelayTwiml(options: TwimlOptions): string {
  const greeting = options.welcomeGreeting ?? DEFAULT_WELCOME_GREETING;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Connect>",
    `    <ConversationRelay url="${escapeXmlAttr(options.wsUrl)}" welcomeGreeting="${escapeXmlAttr(greeting)}" welcomeGreetingInterruptible="any" dtmfDetection="true" interruptible="true" interruptSensitivity="medium" transcriptionProvider="Deepgram" speechModel="nova-3-general" ttsProvider="ElevenLabs" voice="${escapeXmlAttr(options.opponentVoice)}">`,
    `      <Language code="en-US" ttsProvider="ElevenLabs" voice="${escapeXmlAttr(options.opponentVoice)}" />`,
    `      <Language code="en-GB" ttsProvider="ElevenLabs" voice="${escapeXmlAttr(options.coachVoice)}" />`,
    "    </ConversationRelay>",
    "  </Connect>",
    "</Response>",
  ].join("\n");
}

/**
 * Validates Twilio's X-Twilio-Signature header using HMAC-SHA1 over the full URL
 * concatenated with sorted POST form parameters.
 */
export function validateTwilioSignature(
  authToken: string,
  signatureHeader: string | undefined,
  fullUrl: string,
  params: Record<string, string | undefined> = {}
): boolean {
  if (!authToken || !signatureHeader) return false;

  const sortedKeys = Object.keys(params).sort();
  let data = fullUrl;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? "");
  }

  const expected = crypto.createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(signatureHeader, "utf8");

  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
