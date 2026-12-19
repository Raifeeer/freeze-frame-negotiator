# Devpost Submission Package — Freeze-Frame Negotiator

**Hackathon:** Twilio Voice AI Hackathon (Devpost)
**Track:** Track 1 — The Voice AI Agent
**Status:** Hardened pre-submission package ready for Cristian's final review and upload.

---

## Basic info

| Field | Value |
| --- | --- |
| **Project Title** | Freeze-Frame Negotiator |
| **Tagline** | Press 0 mid-call: freeze the deal, hear your coach, win. |
| **Track** | Track 1 — The Voice AI Agent |
| **Phone number** | +1 (269) 241-3421 |
| **Live Control Room** | https://freeze-frame-negotiator.onrender.com |
| **Source code** | https://github.com/Raifeeer/freeze-frame-negotiator (MIT) |

Tagline length: 56 characters.

### Elevator pitch

Freeze-Frame Negotiator turns any phone call into a live negotiation gym. You spar by voice with a tough AI opponent — a landlord pushing a rent hike, a VP holding the line on salary, or a retention rep fighting your cancellation. When you get stuck, press `0`: the scene freezes and a Tactical Coach in a second voice whispers the exact counter-move. Press `0` again, deliver the line, and press `#` for a spoken scorecard of what you won.

---

## Inspiration

The highest-stakes conversations of everyday life — renewing a lease, asking for a raise, cancelling a contract that won't let you go — often happen on the phone, under time pressure, against someone who negotiates for a living. Most people freeze, apologize, or accept the first offer, and leave real money on the table.

Advice articles and scripts don't build phone reflexes. What builds them is practice: live, interruptible, spoken reps, plus a coach who can step in at the exact moment you don't know what to say. Voice AI finally makes that possible, and Twilio ConversationRelay gives us the real-time phone channel — streaming speech, barge-in and keypad input — to do it inside an ordinary phone call.

## What it does

- **Answers a real phone call.** Dial **+1 (269) 241-3421** and a voice greets you and asks you to pick a scenario:
  - `1` **Rent Reduction** — Marcus Vance, a senior leasing manager pushing a $2,200 → $2,450/month renewal.
  - `2` **Salary Raise** — Claire Sterling, a VP of Engineering defending tight pay bands.
  - `3` **Hostile Cancellation** — Derek Cole, a retention specialist who does not want to lose you.
- **Negotiates naturally, and lets you interrupt.** The opponent talks back in character. If you talk over it mid-sentence (barge-in), the server aborts the in-flight LLM response and the opponent reacts to being cut off.
- **Freezes the scene on `0`.** The opponent stops, the voice switches mid-call from the opponent (US English) to the **Tactical Coach** (British English), and the Coach gives you a 1–2 sentence, word-for-word counter-move based on the opponent's last objection and your live leverage. You can ask the Coach follow-ups while frozen.
- **Unfreezes on `0`.** The opponent's voice returns and picks up where the scene paused, so you can deliver the coached line.
- **Debriefs on `#`.** A spoken scorecard reports concessions won, estimated annual savings, a leverage score from 0 to 100, and your top tactical takeaway.
- **Shows everything live (privacy-safe).** The web **Control Room** mirrors live call milestones in real time: phase banner, leverage meter, annual savings, freeze and interrupt counters, concessions ledger, and past session scorecards — with caller phone numbers masked to the last 4 digits and no raw transcripts exposed publicly. It also includes a zero-spend ConversationRelay simulator (`/sim-ws`) for testing without a phone.

## How we built it

- **Twilio Programmable Voice + ConversationRelay.** An incoming call hits `POST /twiml`, which returns `<ConversationRelay>` with `dtmfDetection="true"`, `interruptible="true"`, Deepgram Nova-3 speech-to-text and ElevenLabs text-to-speech. ConversationRelay opens a WebSocket to our server and streams `setup`, `prompt`, `dtmf` and `interrupt` events; we stream text tokens back for Twilio to speak.
- **Dual-voice switching.** The opponent uses an ElevenLabs `en-US` voice and the Coach an `en-GB` voice. Pressing `0` sends a ConversationRelay `language` message (`ttsLanguage: "en-GB"`), so the caller hears a clearly different coach without leaving the call.
- **Node.js + TypeScript engine.** Express serves the TwiML webhook, health check and Control Room; `ws` handles the ConversationRelay socket and the dashboard socket. A per-call state machine moves through `onboarding → negotiating ⇄ frozen_coach → debrief`. Interrupts and DTMF `0`/`#` bypass the message queue and abort the active LLM stream immediately.
- **Claude Haiku 5.5 (`claude-haiku-5-5`)** through the native Anthropic streaming API (SSE), with `thinking: { type: "disabled" }` and a real **7-second first-token `AbortController` timeout** (20-second total). If Anthropic errors, times out, or returns empty text, the turn falls back automatically to **DeepSeek** (`deepseek-chat`), and then to a deterministic mock, so the caller never hears silence. Turns recorded while `frozen_coach` are strictly isolated from the opponent's LLM history.
- **Speech normalizer.** Dollar amounts such as `$3,200` or `$15k` are rewritten into natural spoken English ("three thousand two hundred dollars") before they reach TTS.
- **Neon Postgres** stores sessions and scorecards, with an in-memory fallback if no database is configured.
- **Live Control Room** — a static web app fed by a WebSocket (`/dashboard-ws`).
- **Security & privacy layer.** `/twiml` issues short-lived HMAC-SHA256 signed tokens for `/ws` (unauthenticated upgrades return `401`), validates `X-Twilio-Signature` on `GET` and `POST` when `TWILIO_AUTH_TOKEN` is set, separates the browser simulator onto mock-only `/sim-ws`, masks phone numbers to the last 4 digits, records no call audio, and strips verbatim transcripts from public endpoints.
- **Render** hosts the Dockerized server for persistent WebSocket calls (note: Render Free tier may cold-start after idle periods; upgrading to Starter removes cold starts during active judging windows).
- **Vitest** covers TwiML generation, the Anthropic streaming client and fallbacks, speech normalization, metrics, persistence, unfreeze behavior and WebSocket integration.

## Challenges we ran into

- **Real-time barge-in plus DTMF `0`.** Interrupts and keypresses arrive while the LLM is still streaming speech. We made interrupts and DTMF `0`/`#` preempt the per-call processing queue and abort the active stream with an `AbortController`, keeping only the part of the reply the caller actually heard. We also hit a double-toggle: a single unfreeze gesture could arrive as a repeated `0` (or a spoken "unfreeze") and immediately re-freeze the scene. We added a 2.5-second duplicate-gesture window after each unfreeze to swallow the repeat.
- **Spoken currency for TTS.** Models happily write `$3,200` or `$15k`, which text-to-speech can read awkwardly or skip. We built a normalizer that converts currency formats (`$3,200`, `$3200`, `$1,500.50`, `$15k`, `3,200 dollars`) into natural spoken words before streaming to Twilio.
- **Claude Haiku 5.5 rejected `temperature`.** After switching to `claude-haiku-5-5`, Anthropic returned HTTP 400 — `temperature` is deprecated for this model — so every turn silently fell back to DeepSeek. We removed `temperature` from the Anthropic request and started logging a short API error body so provider failures are visible.
- **Claude Haiku 5.5 spent its token budget thinking.** The Freeze-Frame Coach once said "Scene frozen. Coach here. Press 0 whenever you are ready to unfreeze." with no advice in between. Adaptive thinking consumed the Coach's 220-token budget and emitted no text, and the fallback accepted the empty reply as valid. We set `thinking: { type: "disabled" }` on Anthropic calls and made an empty provider reply fall through to the next provider, restoring sub-500 ms voice streaming.

## Accomplishments that we're proud of

- A working, dialable phone agent at **+1 (269) 241-3421** with three full negotiation scenarios.
- The **Freeze-Frame** mechanic: pausing a live phone negotiation with one keypress, switching to a second voice for coaching, and resuming exactly where the scene stopped.
- **Claude Haiku 5.5** streaming in production with measured time to first token of **~433–498 ms** for the opponent and **~469–791 ms** for the Coach.
- A graceful provider chain (Claude Haiku 5.5 → DeepSeek → deterministic mock) that keeps the call talking even when a provider fails or returns nothing.
- **82/82 Vitest tests passing** (security, privacy, timeouts, Coach phase isolation, barge-in, unfreeze, concession parsing, persistence, and WebSocket integration), Neon Postgres persistence, and a live Control Room.
- Open source under the **MIT** license.

## What we learned

- For voice, **time to first token matters more than total generation time**. Model defaults that are fine for chat — like adaptive thinking or unsupported sampling parameters — can break a phone conversation.
- **Fallbacks need to check content, not just errors.** A successful HTTP response with empty text is still a failure for a caller waiting to hear something.
- **Keypad input is a powerful voice UI primitive.** DTMF gives callers deterministic controls (freeze, debrief, scenario choice) that speech recognition alone can't guarantee.
- ConversationRelay's mid-call `language`/`ttsLanguage` switch is a simple way to give two characters two distinct voices in one call.
- Text written for screens is not text written for ears; normalizing numbers and currency before TTS noticeably improves the experience.

## What's next

- Add post-call written feedback in the Control Room, with the exact coached lines the caller used or missed.
- Let users bring their own scenario (their real renewal letter, offer letter or bill) before calling.
- Track progress across sessions so callers can see their leverage and savings improve over time.
- Add more languages, so callers can practice negotiating in Spanish and other languages.

---

## Built with

`twilio`, `twilio-conversationrelay`, `claude`, `anthropic`, `deepseek`, `typescript`, `nodejs`, `express`, `websockets`, `postgresql`, `neon`, `render`, `vitest`

## Try it out

- Live Control Room: https://freeze-frame-negotiator.onrender.com
- Source code: https://github.com/Raifeeer/freeze-frame-negotiator
- Call the agent: tel:+12692413421 — **+1 (269) 241-3421**

---

## Demo video disclosure (Verified Live Call Replay — 2:43)

> **Transparency note for YouTube & Devpost:** The 2:43 demo video is a **Verified Live Call Replay** recreating the exact verified transcript from live Twilio ConversationRelay call `CA7c30b132ec6f24c17fc898cf9a460014` (2 min 41 s, Claude Haiku 5.5 + Neon Postgres) with ElevenLabs voices alongside live Control Room captures, because the calling tool does not export raw call audio. **Judges are invited to dial `+1 (269) 241-3421` directly to experience the live voice agent firsthand.**

## YouTube demo video outline (2:43)

**Setup:** Phone on speaker next to a laptop showing the Live Control Room (https://freeze-frame-negotiator.onrender.com). Record screen + phone audio. Target length 2:30 (under the 3-minute limit).

| Time | Visual | Narration / action |
| --- | --- | --- |
| **0:00–0:15** | Title card with logo, then the Control Room idle screen. | "This is Freeze-Frame Negotiator. It turns a phone call into a live negotiation gym — and when you're stuck, you press zero, the scene freezes, and a coach whispers your next move." |
| **0:15–0:30** | Phone dials **+1 (269) 241-3421**; Control Room shows the call connecting. | "I'm calling the live Twilio number. ConversationRelay streams my speech to our server and streams the AI's reply back as voice." Press **`1`** for Rent Reduction. |
| **0:30–0:55** | Marcus Vance opens with the rent hike; transcript appears in orange. | Let Marcus speak, then **interrupt him mid-sentence** with a counteroffer. "I can cut him off mid-sentence — barge-in aborts his reply and he reacts to being interrupted." |
| **0:55–1:25** | Press **`0`**. Banner turns ice-blue: FROZEN — TACTICAL COACH; Coach line appears in blue in the British voice. | "I'm stuck, so I press zero. The scene freezes and the Tactical Coach, in a different voice, gives me the exact counter-move based on his last objection." Let the Coach finish. |
| **1:25–1:50** | Press **`0`** again; banner returns to LIVE. Deliver the coached counteroffer; show the concession ledger and savings counter update. | "Press zero again, and I'm back with Marcus. Now I deliver the line." Let Marcus respond to the counteroffer. |
| **1:50–2:10** | Press **`#`**; spoken debrief plays; scorecard appears in Past Sessions. | "When I'm done, I press pound for a spoken debrief: concessions won, annual savings, leverage score and my top takeaway — saved to Neon Postgres." |
| **2:10–2:30** | Quick architecture graphic / GitHub README, then end card with links. | "Under the hood: Twilio ConversationRelay, a Node.js and TypeScript engine, Claude Haiku 5.5 streaming with DeepSeek fallback, and Neon Postgres. Call +1 (269) 241-3421 and try to win your deal. Code is on GitHub, MIT licensed." |

**End card:** freeze-frame-negotiator.onrender.com · github.com/Raifeeer/freeze-frame-negotiator · +1 (269) 241-3421

---

## Pre-submission checklist

- [x] Public GitHub repository with MIT license
- [x] Live Control Room deployed on Render
- [x] Dialable number: +1 (269) 241-3421
- [x] Live-call verification with Claude Haiku 5.5 + Freeze-Frame Coach + Neon Postgres (`CA7c30b132ec6f24c17fc898cf9a460014`)
- [x] Security, privacy, timeout, and Coach-isolation hardening pass (**82/82** Vitest tests passing)
- [x] Demo video produced (2:43, 1080p, Verified Live Call Replay — ready for YouTube upload with Cristian's approval)
- [ ] Upload YouTube demo video & submit Devpost form (requires Cristian's explicit approval)
