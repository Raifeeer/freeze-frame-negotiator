import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildConversationRelayTwiml, validateTwilioSignature } from "../src/twiml.js";

describe("TwiML generator & Twilio signature validation", () => {
  it("generates valid ConversationRelay TwiML with DTMF, interruptible, and dual voices", () => {
    const xml = buildConversationRelayTwiml({
      wsUrl: "wss://demo.example.com/ws",
      opponentVoice: "voice-opponent-1",
      coachVoice: "voice-coach-2",
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain("<Response>");
    expect(xml).toContain("<Connect>");
    expect(xml).toContain('url="wss://demo.example.com/ws"');
    expect(xml).toContain('dtmfDetection="true"');
    expect(xml).toContain('interruptible="true"');
    expect(xml).toContain('voice="voice-opponent-1"');
    expect(xml).toContain('<Language code="en-US" ttsProvider="ElevenLabs" voice="voice-opponent-1" />');
    expect(xml).toContain('<Language code="en-GB" ttsProvider="ElevenLabs" voice="voice-coach-2" />');
  });

  it("validates official HMAC-SHA1 Twilio signatures", () => {
    const authToken = "test-auth-token-12345";
    const url = "https://demo.example.com/twiml";
    const params = { CallSid: "CA123", From: "+15550001111" };

    const sortedPayload = url + "CallSidCA123From+15550001111";
    const validSig = crypto
      .createHmac("sha1", authToken)
      .update(sortedPayload, "utf8")
      .digest("base64");

    expect(validateTwilioSignature(authToken, validSig, url, params)).toBe(true);
    expect(validateTwilioSignature(authToken, "invalid-signature==", url, params)).toBe(false);
    expect(validateTwilioSignature(authToken, undefined, url, params)).toBe(false);
  });
});
