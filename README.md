<p align="center">
  <img src="public/logo.svg" alt="Freeze-Frame Negotiator logo" width="288" height="64">
</p>

<h1 align="center">Freeze-Frame Negotiator</h1>

<p align="center"><b>Press <code>0</code> mid-call to freeze a tough negotiator and hear a live Tactical Coach whisper your next move.</b></p>

<p align="center">
  <b>Twilio Voice AI Hackathon — Track 1: <i>The Voice AI Agent</i></b><br>
  🎛️ <a href="https://freeze-frame-negotiator.onrender.com"><b>Live Control Room</b></a> &nbsp;·&nbsp;
  📞 <b>Call <a href="tel:+12692413421">+1 (269) 241-3421</a></b> &nbsp;·&nbsp;
  📝 <a href="docs/DEVPOST_SUBMISSION.md">Devpost submission package</a> &nbsp;·&nbsp;
  ⚖️ MIT License
</p>

---

## What it is

**Freeze-Frame Negotiator** is a real-time phone negotiation sparring partner built on **Twilio ConversationRelay**. Call in and negotiate live against an assertive AI opponent — a property manager pushing a rent hike, a VP holding the line on salary, or a retention rep fighting a cancellation.

At **any moment mid-call, press `0`**: the opponent freezes, and a **Tactical Coach** in a second voice (British English, `en-GB`) tells you the exact counter-move based on the opponent's last objection and your live leverage. Press `0` again to unfreeze and deliver the line yourself. Press `#` for a **spoken debrief** with your scorecard.

- **Opponent voice:** ElevenLabs `en-US`
- **Coach voice:** ElevenLabs `en-GB`, switched mid-call via ConversationRelay `{ "type": "language", "ttsLanguage": "en-GB" }`
- **Brain:** **Claude Haiku 5.5** (`claude-haiku-5-5`) streaming, with automatic fallback to **DeepSeek** (`deepseek-chat`) and then a deterministic mock
- **Memory:** **Neon Postgres**, with in-memory fallback

---

## Try It in 60 Seconds

1. Open the **Live Control Room** at **<https://freeze-frame-negotiator.onrender.com>** in your browser.
2. **Call `+1 (269) 241-3421`** from any phone.
3. When the voice greets you, choose a scenario on your keypad:
   - **`1`** — Rent Reduction (Marcus Vance, Senior Leasing Manager)
   - **`2`** — Salary Raise (Claire Sterling, VP of Engineering)
   - **`3`** — Hostile Cancellation (Derek Cole, ApexStream Retention)
4. **Negotiate out loud.** Talk over the opponent mid-sentence to **interrupt (barge-in)** — the in-flight LLM stream is aborted and the opponent reacts to being cut off.
5. **Press `0`** to **freeze** the scene and summon the **Freeze-Frame Coach**. Listen to the counter-move (you can ask the Coach follow-up questions while frozen).
6. **Press `0` again** to **unfreeze** and deliver your counteroffer to the opponent.
7. **Press `#`** for the **Spoken Debrief**: concessions won, estimated annual savings, leverage score (0–100) and top takeaway.
8. Watch the privacy-safe live activity feed, leverage meter, savings counter and scorecard update live in the Control Room the whole time.

> No phone handy? The Control Room includes a built-in **ConversationRelay Simulator** over `/sim-ws` that speaks the same WebSocket protocol as Twilio (`setup`, `prompt`, `dtmf`, `interrupt`) in deterministic zero-spend demo mode.

---

## Screenshots

| Live call — negotiation active | Frozen — Tactical Coach |
| --- | --- |
| ![Control Room during a live rent negotiation: LIVE banner, leverage meter, dual-speaker transcript and ConversationRelay simulator](docs/screenshots/live-call.png) | ![Control Room after pressing 0: FROZEN — TACTICAL COACH banner, Coach reply in the transcript, concession ledger showing $1,500/yr](docs/screenshots/frozen-coach.png) |
| **Live Call — Negotiation Active.** The opponent (orange) pushes the renewal; the caller (white) counters. Leverage, savings, freezes and interrupts update in real time. | **Frozen — Tactical Coach.** After `0`, the banner turns ice-blue, the Coach (blue) whispers a word-for-word counter-move, and the concession ledger tracks what you win. |

<p align="center">
  <img src="docs/screenshots/brand-assets.png" alt="Freeze-Frame Negotiator brand assets: logo and favicon sizes on dark and light surfaces" width="900"><br>
  <sub><b>Brand assets.</b> <code>logo.svg</code> and <code>favicon.svg</code> on dark and light surfaces.</sub>
</p>

---

## How it works: the Freeze-Frame loop

1. **🔴 LIVE — Negotiate.** Argue with the opponent. Barge-in sends a ConversationRelay `interrupt`; the server aborts the active LLM stream immediately (`AbortController`) and keeps only the part the caller actually heard.
2. **❄️ FROZEN — Press `0`.** Any speech in progress is cut. The TTS voice switches to the `en-GB` Coach, who analyzes the opponent's last objection and your leverage and gives a 1–2 sentence counter-move.
3. **▶️ UNFREEZE — Press `0` again.** The voice switches back to `en-US` and the opponent picks up where the scene paused. A duplicate `0` within 2.5 s of unfreezing is swallowed so one keypress never toggles twice.
4. **🏁 DEBRIEF — Press `#`.** A spoken scorecard is read aloud, and the session is saved to Neon Postgres (or memory).

### Scenarios

| Key | Scenario | Opponent | Stakes |
| --- | --- | --- | --- |
| `1` | **Rent Reduction Showdown** | Marcus Vance, Senior Leasing Manager | $2,200 → $2,450/mo renewal hike ($3,000–$3,600/yr) |
| `2` | **Salary Raise Negotiation** | Claire Sterling, VP of Engineering | $115k → $130k base ($15,000/yr) |
| `3` | **Hostile Retention Cancellation** | Derek Cole, ApexStream Retention | $149/mo bundle + $180 early termination fee ($1,968/yr) |

---

## Architecture

```text
   📞 Caller (+1 269 241-3421)
   voice + DTMF 0 / # + barge-in
            │
            ▼
 ┌───────────────────────────────────────────┐
 │ Twilio Programmable Voice                 │
 │ POST /twiml → <ConversationRelay>         │
 │ Deepgram Nova-3 STT · ElevenLabs TTS      │
 │ dtmfDetection · interruptible             │
 └────────────────────┬──────────────────────┘
                      │ WSS /ws  (setup, prompt, dtmf, interrupt)
                      ▼
 ┌───────────────────────────────────────────────────────────────────────┐
 │ Freeze-Frame Negotiator — Node.js + TypeScript (Express + ws)         │
 │                                                                       │
 │  CallSessionController            Speech normalizer                   │
 │  onboarding → negotiating ⇄       $3,200 → "three thousand            │
 │  frozen_coach → debrief           two hundred dollars" for TTS        │
 │         │                                                             │
 │         ├──► LLM (streaming)                                          │
 │         │     1. Claude Haiku 5.5 (claude-haiku-5-5, SSE)             │
 │         │        thinking: { type: "disabled" }                       │
 │         │     2. DeepSeek (deepseek-chat)      ← automatic fallback   │
 │         │     3. Deterministic mock            ← last resort          │
 │         │                                                             │
 │         ├──► Neon Postgres (sessions, scorecards) · memory fallback   │
 │         └──► DashboardHub ── WSS /dashboard-ws ──► Live Control Room  │
 └───────────────────────────────────────────────────────────────────────┘
```

**Security, Privacy & Resilience**

- **Authenticated Twilio WebSocket (`/ws`):** `/twiml` mints a short-lived HMAC-SHA256 token bound to the `CallSid` (`/ws?token=...`). Unauthenticated, tampered, or expired `/ws` upgrades are rejected with HTTP `401 Unauthorized` before upgrading.
- **Twilio Signature Validation & Rate Limiting:** `GET /twiml` and `POST /twiml` validate `X-Twilio-Signature` automatically whenever `TWILIO_AUTH_TOKEN` is configured (unless explicitly disabled) and enforce per-IP rate limiting.
- **Separated Zero-Spend Simulator (`/sim-ws`):** The browser simulator runs on a dedicated `/sim-ws` endpoint locked to the deterministic mock client (zero AI API spend), with server-generated `SIM-*` IDs, payload caps, connection limits, and turn caps.
- **Privacy & PII Protection:** No call audio is recorded. Caller phone numbers are masked to the last 4 digits (`***-***-3421`), and public endpoints (`/api/sessions`, `/api/sessions/:callSid`, `/dashboard-ws`) expose only privacy-safe metrics, scorecards, and status milestones — never raw phone numbers or full verbatim transcripts.
- **Real 7-Second First-Token Timeout + Fallback:** Anthropic and DeepSeek streaming calls enforce a real `AbortController` 7,000 ms first-token timeout (20,000 ms total). If Anthropic errors, times out, or returns empty text, the turn automatically falls back to DeepSeek and then to the deterministic mock.
- **Coach Phase Isolation:** Turns recorded while `phase === "frozen_coach"` (caller questions to the Coach, Coach replies, and unfreeze utterances) are strictly filtered out of the Opponent's LLM context.
- **Interrupt & Session Integrity:** Interrupts and DTMF `0` / `#` bypass the per-call queue and abort the active stream immediately while capturing partial spoken text. Closed sessions (`endedAt != null`) cannot be overwritten.

### Stack

| Layer | Technology |
| --- | --- |
| Telephony | Twilio Programmable Voice + **ConversationRelay** (Deepgram Nova-3 STT, ElevenLabs TTS, DTMF, barge-in) |
| Server | Node.js, TypeScript, Express, `ws` |
| LLM | **Claude Haiku 5.5** (`claude-haiku-5-5`, native Anthropic streaming SSE) → DeepSeek `deepseek-chat` → deterministic mock |
| Database | **Neon Postgres** (`pg`), in-memory fallback |
| Control Room | Static web app (`public/`) fed by `/dashboard-ws`, with a built-in ConversationRelay simulator |
| Hosting | Render (Docker) |
| Tests | Vitest |

---

## Verified results

| Check | Result |
| --- | --- |
| Vitest suite | **82/82 passing** |
| Claude Haiku 5.5 — opponent, time to first token | **~433–498 ms** |
| Claude Haiku 5.5 — Freeze-Frame Coach, time to first token | **~469–791 ms** |
| Production `/health` | `mode: "live"`, `llmProvider: "anthropic"`, `dbBackend: "postgres"` |
| License | MIT |

---

## Local setup

```bash
git clone https://github.com/Raifeeer/freeze-frame-negotiator.git
cd freeze-frame-negotiator
npm install
cp .env.example .env     # optional — runs in deterministic mock mode with no keys
npm run dev              # http://localhost:3000
```

### Build & test

```bash
npm run build   # TypeScript compile → dist/
npm test        # Vitest unit + WebSocket integration suite (82 tests)
npm start       # run the compiled server
```

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | Recommended | Enables **Claude Haiku 5.5** (`claude-haiku-5-5`) as the primary streaming provider. |
| `DEEPSEEK_API_KEY` | Optional | Enables **DeepSeek** (`deepseek-chat`); used as automatic fallback if Anthropic fails. |
| `DATABASE_URL` | Optional | **Neon Postgres** connection string. Without it, sessions are kept in memory. |
| `LLM_MODE` | Optional | `auto` (default: live if any key is set, else mock), `live`, or `mock`. Provider order: Anthropic → DeepSeek → mock. |

Other optional settings (`PORT`, `PUBLIC_HOST`, `ANTHROPIC_MODEL`, `DEEPSEEK_MODEL`, ElevenLabs voice IDs, Twilio signature validation) are documented in [`.env.example`](.env.example).

---

## Twilio setup

1. Deploy the server to a host with persistent WebSockets (a `Dockerfile` is included; production runs on Render).
2. In **Twilio Console → Phone Numbers → Active Numbers**, open your number.
3. Under **Voice Configuration → A call comes in**, set the webhook to `https://<your-host>/twiml` with **HTTP POST**.
4. Save and call the number.

---

## License

[MIT](LICENSE) © 2026 Cristian Dicen
