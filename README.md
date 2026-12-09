# SapaDesk — Bilingual AI Front-Desk Voice Agent

**SapaDesk** is a phone-in AI receptionist for small businesses. A caller rings a
Twilio number and talks — in **English or Bahasa Indonesia** — to a friendly
virtual front desk that can:

- 📖 **Answer FAQs** — opening hours, location, services and prices, insurance,
  payment, parking, first-visit info, emergencies (from a local knowledge base)
- 🗓️ **Book appointments** — collects name, treatment, day and time
  conversationally, validates the slot against opening hours (closed Sundays,
  no bookings outside hours), reads the booking back for confirmation, and
  stores a structured booking record
- ✉️ **Take a message** — captures the caller's message word-for-word for staff
- 🙋 **Hand off to a human** — explains the transfer and ends the Conversation
  Relay session with `handoffData` so production wiring can route the call
- 📋 **Summarize every call** — at hang-up the agent stores a short summary +
  full transcript + structured booking/message records, shown on a web
  dashboard

The demo persona is a dental clinic, **Sapa Dental Studio** in Jakarta — but
the clinic name, agent name and the whole knowledge base are configuration,
so any small business can adopt it.

> **Hackathon:** Twilio Voice AI Virtual Hackathon (Devpost) — **Track 1:
> Voice AI Agent**. Submissions due **January 25, 2027, 5:00 PM PT**.
> Prizes per track: 1st $7,500 · 2nd $3,000 · plus six $1,500 honorable mentions.

---

## How it works

```
Caller ──phone──▶ Twilio number ──webhook──▶ POST /twiml
                                                │  TwiML: <Connect><ConversationRelay url="wss://…/relay">
                                                ▼
Twilio Conversation Relay (STT + TTS) ◀──WebSocket──▶ SapaDesk server (this repo)
   setup / prompt / dtmf / interrupt                    │
   text tokens / language / end                         ├─ Conversation engine (shared)
                                                        │    ├─ deterministic flows: booking,
                                                        │    │  message, handoff, cancel
                                                        │    ├─ FAQ knowledge base (JSON)
                                                        │    └─ Gemini (free-form chat)
                                                        └─ Call store → Dashboard (/)
                                                              Text-chat tester (/chat)
```

**Conversation Relay does the ears and mouth** (speech-to-text, text-to-speech,
barge-in detection). SapaDesk only exchanges JSON messages with it:

| From Twilio | Meaning | SapaDesk's response |
|---|---|---|
| `setup` | session starts (callSid, from, customParameters) | create per-call engine state |
| `prompt` | caller speech (`voicePrompt`, `lang`, `last`) | stream `text` tokens back, final token `last: true` |
| `interrupt` | caller barged in (`utteranceUntilInterrupt`) | stop the current reply; trim stored history to what was actually heard |
| `dtmf` | keypad press (`digit`) | speak a short "just talk to me" note (first press only) |
| — | agent → Twilio `language` | switch STT/TTS language mid-call (dual mode) |
| — | agent → Twilio `end` + `handoffData` | human handoff / polite call end; data lands on the `<Connect>` action callback (`POST /twiml/action`) |

Protocol details follow Twilio's official documentation:

- Getting and sending WebSocket messages —
  https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- TwiML reference: `<ConversationRelay>` (attributes, `<Language>` nouns,
  automatic language detection requirements) —
  https://www.twilio.com/docs/voice/twiml/connect/conversationrelay

### Bilingual by design

- The engine detects the caller's language from their first utterance (and
  from the `lang` field on Twilio `prompt` messages) and answers in that
  language; saying *"speak English"* / *"bahasa Indonesia"* switches any time.
- **Two relay language modes** (env `RELAY_LANGUAGE_MODE`):
  - `multi` (default) — Twilio's documented auto-detection pairing: Deepgram
    STT with `transcriptionLanguage="multi"` + ElevenLabs multilingual TTS;
    each reply's first token carries `lang="multi"` so ElevenLabs voices the
    reply in its own language.
  - `dual` — both languages declared as `<Language>` nouns with Google TTS
    voices; the app sends a `language` switch message when the caller's
    language changes. Use this if ElevenLabs isn't enabled on the account.

### LLM + deterministic core

- With `GEMINI_API_KEY` set, free-form conversation goes to **Google Gemini**
  (OpenAI-compatible endpoint, streaming, sentence-paced for TTS), with the
  clinic's facts injected into the system prompt so answers stay grounded.
- **Bookings, messages, cancellations and handoffs always run as a code
  state machine** in both modes — so the structured records judges see on the
  dashboard are reliable, never hallucinated.
- **No key? No problem.** Without `GEMINI_API_KEY` the agent runs a fully
  scripted rule-based dialogue (keyword FAQ matching + slot-filling booking)
  and the demo works end to end. Set `GEMINI_API_KEY` later and it upgrades
  itself — check `GET /health` to see the active mode.

## Run it locally

Requirements: Node.js ≥ 18.

```bash
npm install
cp .env.example .env        # optional — defaults work out of the box
npm start                   # http://localhost:3000
npm test                    # self-test: 25 checks, fallback mode, no keys needed
```

Then open:

- **http://localhost:3000/** — dashboard of stored calls/bookings
- **http://localhost:3000/chat** — text-chat tester (same engine as the phone
  agent; great for judges who can't call). End a session to save it to the
  dashboard.
- **http://localhost:3000/health** — mode, model, stored-call count

To try the real phone flow locally, expose the server with a tunnel
(e.g. `ngrok http 3000`), set `PUBLIC_WSS_URL=wss://<your-tunnel>/relay`,
and point a Twilio number's voice webhook at `https://<your-tunnel>/twiml`.

## Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP bind |
| `PUBLIC_WSS_URL` | *(derived from request Host)* | Public `wss://` URL Twilio connects to |
| `GEMINI_API_KEY` | *(empty = fallback mode)* | Your own Google Gemini API key |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model for chat + call summaries |
| `CLINIC_NAME` / `AGENT_NAME` | `Sapa Dental Studio` / `Sapa` | Demo business persona |
| `RELAY_LANGUAGE_MODE` | `multi` | `multi` (auto-detect) or `dual` (Google voices) |
| `RELAY_VOICE_MULTI`, `RELAY_VOICE_EN`, `RELAY_VOICE_ID` | see `.env.example` | TTS voices per mode |
| `TWILIO_AUTH_TOKEN` | *(empty)* | If set, `POST /twiml` validates Twilio signatures |
| `DATA_FILE` | `data/calls.json` | Call-record persistence (`none` = in-memory only) |

Clinic facts, services, prices and FAQ answers live in
**`data/knowledge-base.json`** — edit that file (EN + ID strings side by side)
to re-skin SapaDesk for another business.

## Deploy checklist (for wang — account steps only you can do)

1. **Twilio account + number.** Create/upgrade a Twilio account and get a
   voice-capable phone number that judges can call.
2. **Conversation Relay promo code.** Conversation Relay is **not available
   on trial accounts** — request the hackathon's **$25 promo code** (first
   come, first served; **request by January 22, 2027**) and apply it to the
   account.
3. **Pick a public host with `wss://` support** (Render / Fly.io / Railway /
   a small VPS with TLS all work — the app is a single Node process).
   Deploy this repo, set env vars: `GEMINI_API_KEY` (your own key),
   `PUBLIC_WSS_URL=wss://<host>/relay`, and optionally `TWILIO_AUTH_TOKEN`.
4. **Wire the number.** In the Twilio Console, set the number's
   *“A call comes in”* voice webhook to `POST https://<host>/twiml`.
5. **Test call.** Ring the number; try English and Indonesian; book an
   appointment; ask for a human. Watch the record appear on the dashboard.
   If ElevenLabs TTS isn't enabled on the account, set
   `RELAY_LANGUAGE_MODE=dual` and redeploy.
6. **Devpost submission.** Include: project description, link to the public
   GitHub repo, **the Twilio phone number** (judges must be able to call it
   or trigger a call), and a **demo video under 3 minutes** (YouTube).
   Suggested built-with tags: Twilio Conversation Relay, Google Gemini,
   Node.js, WebSockets.

## Project layout

```
src/
  server.js    HTTP routes: /twiml, /twiml/action, /health, dashboard,
               /chat tester, /api/chat, /api/calls, WS upgrade
  relay.js     Conversation Relay WebSocket handler (setup/prompt/
               interrupt/dtmf/end, token streaming, language switching)
  engine.js    Conversation engine shared by voice + chat: language
               detection, intent routing, booking/message state machines,
               LLM orchestration, call summaries + record storage
  gemini.js    Gemini client (OpenAI-compatible endpoint, SSE streaming
               re-emitted as sentence pieces for TTS)
  kb.js        Knowledge-base access, FAQ/service matching, day/time
               parsing (EN + ID, incl. "setengah 3" = 2:30) and
               opening-hours validation
  language.js  EN/ID detection + every spoken string template
  store.js     Call records: in-memory + optional JSON file persistence
  config.js    Env config (+ tiny built-in .env loader)
data/knowledge-base.json   Clinic facts, services, prices, FAQs (EN + ID)
public/        dashboard.html, chat.html
test/selftest.js           npm test — boots the server and runs 25 checks
```

## Notes & limitations (honest demo scope)

- The human handoff is a **demo handoff**: the agent explains the transfer
  and ends the relay session with `handoffData`; the `/twiml/action`
  callback currently thanks the caller and hangs up. Wiring a real
  `<Dial>` transfer target is a small, documented next step.
- Call records persist to a single JSON file — perfect for a demo/judging
  period; swap `store.js` for a real database for production.
- Dashboard summaries are written in English (staff-facing), regardless of
  the call's language; transcripts keep the original languages.
