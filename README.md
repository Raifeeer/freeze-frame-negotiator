# Freeze-Frame Negotiator

**Twilio Voice AI Hackathon — Track 1: The Voice AI Agent**

A real-time phone negotiation simulator powered by **Twilio ConversationRelay**, **ElevenLabs dual-voice switching**, and a **streaming LLM** (**Claude Haiku** via the native Anthropic API for lowest latency, with **DeepSeek** as automatic fallback). Call in to spar against a tough landlord, a budget-tight VP, or an aggressive retention rep—and at **any moment mid-call, press `0` to freeze the room** and summon a live **Tactical Coach** in a second voice who whispers your exact counter-move. Press `0` again to unfreeze and deliver the line live.

---

## The Problem

High-stakes negotiations—rent renewals, salary raises, and hostile subscription cancellations—happen over the phone under time pressure. People freeze up, apologize, or cave on the first objection, leaving thousands of dollars a year on the table. Reading blog posts doesn't build phone reflexes; you need live, interruptible voice reps with real-time coaching.

## Signature Mechanic: Live Freeze-Frame (`DTMF 0`)

1. **Live Negotiation (`🔴 LIVE`):** You argue live with an assertive Opponent (ElevenLabs `en-US` voice). Interrupt them mid-sentence and the server immediately aborts the in-flight LLM stream (`AbortController`) and adapts the Opponent's next line to your interruption.
2. **Freeze-Frame (`Press 0` → `❄️ FROZEN`):** Time stops for the Opponent. ConversationRelay switches mid-call to the **Tactical Coach** voice (`en-GB`) via `{ type: "language", ttsLanguage: "en-GB" }`. The Coach analyzes the Opponent's exact last objection and your live leverage score, delivering a 1–2 sentence word-for-word counter-move. You can even ask the Coach follow-up questions while frozen—the Opponent never hears a word.
3. **Unfreeze (`Press 0` again):** Voice switches back to `en-US` and the Opponent picks up right where the room paused.
4. **Spoken Debrief (`Press #`):** Instant spoken scorecard summarizing concessions won, estimated annual USD savings, leverage score (0–100), and top tactical takeaway—persisted to Neon Postgres (or in-memory fallback).

---

## Architecture

```text
                        ┌──────────────────────────────────────────────┐
   Phone Caller         │     Twilio Programmable Voice                │
  (Voice + DTMF 0/#) ──►│  POST /twiml -> <ConversationRelay>          │
                        │  Deepgram Nova-3 STT + ElevenLabs Dual TTS   │
                        └──────────────────────┬───────────────────────┘
                                               │ WSS /ws
                                               ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                 Freeze-Frame Negotiator Server (Node.js + TS)                │
│                                                                              │
│  ┌─────────────────────┐   ┌──────────────────────┐   ┌───────────────────┐ │
│  │ CallSessionController│◄─►│ Claude Haiku / DeepSeek│   │ Leverage & Savings│ │
│  │ State Machine:       │   │ Client + AbortSignal │   │ Intelligence      │ │
│  │ onboarding ->        │   │ (or Mock Fallback)   │   │ (0-100 + $/yr)    │ │
│  │ negotiating <->      │   └──────────────────────┘   └───────────────────┘ │
│  │ frozen_coach ->      │                                                    │
│  │ debrief              │   ┌──────────────────────┐   ┌───────────────────┐ │
│  └──────────┬──────────┘   │ Neon Postgres Repo   │   │ DashboardHub      │ │
│             │              │ (Auto-fallback: Mem) │   │ WSS /dashboard-ws │ │
│             └─────────────►└──────────────────────┘   └─────────┬─────────┘ │
└─────────────────────────────────────────────────────────────────┼───────────┘
                                                                  ▼
                                               ┌──────────────────────────────┐
                                               │ Companion Live Web Dashboard │
                                               │ + Built-in /ws Simulator     │
                                               └──────────────────────────────┘
```

---

## Scenarios Included

| Key | Scenario | Opponent | Annual Stakes |
| --- | --- | --- | --- |
| `1` | **Rent Reduction Showdown** | Marcus Vance, Senior Leasing Manager | $2,200 → $2,450/mo hike (**$3,000–$3,600/yr**) |
| `2` | **Salary Raise Negotiation** | Claire Sterling, VP of Engineering | $115k → $130k base (**$15,000/yr**) |
| `3` | **Hostile Retention Cancellation** | Derek Cole, ApexStream Retention | $149/mo bundle + $180 ETF (**$1,968/yr**) |

---

## Quick Start (Local Development)

```bash
# 1. Install dependencies
npm install

# 2. Configure environment (optional — works out of the box in deterministic mock mode)
cp .env.example .env

# 3. Run in development mode
npm run dev

# 4. Open Live Dashboard + Built-in ConversationRelay Simulator
open http://localhost:3000
```

### Build & Test

```bash
npm run build   # TypeScript strict compile -> dist/
npm test        # Full Vitest unit + WebSocket integration suite
```

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP & WebSocket listening port |
| `PUBLIC_HOST` | *(request host)* | Public hostname used in `wss://<host>/ws` TwiML |
| `ANTHROPIC_API_KEY` | *(empty)* | Anthropic API key; enables native streaming **Claude Haiku** (primary, lowest-latency provider) |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic API base URL |
| `ANTHROPIC_MODEL` | `claude-haiku-4-5-20251001` | Anthropic model identifier |
| `DEEPSEEK_API_KEY` | *(empty)* | DeepSeek API key for live streaming LLM replies (alternative; automatic fallback if Anthropic errors) |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | OpenAI-compatible chat completions base URL |
| `DEEPSEEK_MODEL` | `deepseek-chat` | Model identifier |
| `LLM_MODE` | `auto` | `auto` (live if any key set, else mock), `live`, or `mock`. Provider order: Anthropic > DeepSeek > mock |
| `OPPONENT_VOICE` | `UgBBYS2sOqTuMpoF3BR0` | ElevenLabs voice ID for Opponent (`en-US`) |
| `COACH_VOICE` | `onwK4e9ZLuTAKqWW03F9` | ElevenLabs voice ID for Tactical Coach (`en-GB`) |
| `TWILIO_VALIDATE_SIGNATURE` | `false` | Set `true` to enforce `X-Twilio-Signature` HMAC-SHA1 verification on `POST /twiml` |
| `TWILIO_AUTH_TOKEN` | *(empty)* | Twilio Auth Token (required when signature validation is enabled) |
| `DATABASE_URL` | *(empty)* | Neon Postgres connection string; falls back seamlessly to in-memory store |

---

## Twilio ConversationRelay Setup

1. Deploy this server to a 24/7 WebSocket-friendly host (see Deployment below) so long calls never hit serverless timeouts.
2. In the **Twilio Console → Phone Numbers → Manage → Active Numbers**, select your US number.
3. Under **Voice Configuration → A call comes in**, set Webhook to:
   - **URL:** `https://<your-host>/twiml`
   - **HTTP:** `POST`
4. Save and dial the number!

---

## 24/7 Deployment Options (No 300s Serverless Timeouts)

A production `Dockerfile` is included so you can deploy anywhere with persistent WebSockets:

- **Fly.io:** `fly launch --dockerfile Dockerfile` + `fly secrets set ANTHROPIC_API_KEY=... DATABASE_URL=...` (or `DEEPSEEK_API_KEY`)
- **Render:** Create a **Web Service** using the included `Dockerfile`, set `PUBLIC_HOST` to your `.onrender.com` domain, plus `ANTHROPIC_API_KEY` (primary) or `DEEPSEEK_API_KEY`, and `DATABASE_URL`.
- **Railway / Google Cloud Run:** Point directly at the repo with the `Dockerfile` (Cloud Run supports WebSockets up to 60 min per request).

---

## 2-Minute Judging Demo Script

1. **Open the Live Dashboard** (`/`) side-by-side with your phone (or use the built-in Simulator).
2. **Dial the Twilio number** and press **`1`** for *Rent Reduction Showdown*. Marcus immediately pushes a $250/mo hike.
3. **Interrupt Marcus mid-sentence**—watch the dashboard log the interruption and see Marcus react naturally to being cut off.
4. **Press `0` (Freeze-Frame):** The dashboard turns electric ice-blue (**❄️ FROZEN — TACTICAL COACH**), the voice switches to the British Tactical Coach, and whispers your exact comps + vacancy-cost anchor.
5. **Press `0` again to Unfreeze** and deliver the Coach's line. Marcus concedes flat $2,200/mo rent + waived $200 renewal fee—the live savings counter jumps to **$3,200/yr**.
6. **Press `#` for Spoken Debrief** to hear your final scorecard and see it persisted in Past Sessions.

---

## License

MIT License — Copyright (c) 2026 Cristian Dicen. See [LICENSE](./LICENSE).
