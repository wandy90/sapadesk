# BUILD-NOTES — SapaDesk (Twilio Voice AI Hackathon, Track 1)

Built 2026-12-09. Status: **complete codebase, all tests passing, not deployed**
(no Twilio/Devpost accounts created, no promo requested — those are wang's steps).

## What was built

Bilingual (EN/ID) AI front-desk voice agent "SapaDesk" for a demo dental clinic
(Sapa Dental Studio): FAQ answering, validated appointment booking, message
taking, demo human handoff, per-call summaries + structured records on a web
dashboard, plus a text-chat tester that runs the identical engine over HTTP.

## Files

| File | Role |
|---|---|
| `src/server.js` | HTTP server: `POST /twiml` (+ optional Twilio signature validation), `POST /twiml/action`, `GET /health`, dashboard `/`, chat tester `/chat`, `POST /api/chat`, `POST /api/chat/end`, `GET /api/calls`, WS upgrade on `/relay` |
| `src/relay.js` | Conversation Relay WS handler: setup/prompt/dtmf/interrupt/info/error; one-chunk-delay token streaming so the final token carries `last:true`; interrupt cancels the turn + trims history to `utteranceUntilInterrupt`; `language` switch messages (dual mode); `end` + `handoffData` on handoff/goodbye |
| `src/engine.js` | Shared conversation engine: language detection/locking, intent routing, booking + message state machines (deterministic in both modes), LLM orchestration with callback→generator streaming bridge, template + optional Gemini call summaries, record finalization |
| `src/gemini.js` | Gemini via OpenAI-compatible endpoint (`/v1beta/openai/chat/completions`), SSE streaming re-emitted as sentence pieces; key only from `GEMINI_API_KEY` env |
| `src/kb.js` | KB loading + `{{token}}` templating, FAQ/service keyword matching, EN/ID day & time parsing (incl. Indonesian "setengah 3" = 2:30, "jam 10 pagi"), opening-hours validation (closed Sundays) |
| `src/language.js` | EN/ID detection wordlists, explicit-switch detection, yes/no matching, all spoken-string templates in both languages |
| `src/store.js` | Call records in memory + JSON file persistence (`DATA_FILE`, `none` = memory only), capped at 500 |
| `src/config.js` | Env config with a tiny built-in `.env` loader (no dotenv dep) |
| `data/knowledge-base.json` | Clinic facts, hours, 8 services with prices, 10 FAQs — EN + ID |
| `public/dashboard.html` | Stored calls/bookings/summaries/transcripts, auto-refresh |
| `public/chat.html` | Text-chat tester with suggestion chips + end-session button |
| `test/selftest.js` | Boots the real server (fallback mode, temp data file) and runs 25 checks |
| `.env.example`, `README.md` | Config template; full docs + wang's deploy checklist |

Only runtime dependency: `ws` (installed; everything else is Node built-ins).

## Test results (2026-12-09, this machine, Node v24.22.1)

- `node --check` — clean on all 9 JS files (`npm run check`).
- `npm test` — **25/25 checks passed**, covering: health/fallback mode; TwiML
  shape + `PUBLIC_WSS_URL`; EN FAQ (hours, price); full EN booking flow
  (name→day→time→confirm→stored record); ID FAQ in Indonesian; full ID booking
  flow; `/api/calls` contents + summaries; simulated Conversation Relay WS
  session (setup → prompt streamed reply with `last:true` → interrupt → dtmf
  note → human handoff reply → `end` with `live-agent-handoff` handoffData →
  call stored with handoff flag + summary).
- Dual language mode TwiML also rendered and eyeballed (both `<Language>`
  nouns present, correct voices/providers).
- One test-harness bug was found and fixed during the run (a WS listener race
  in the test itself, not the server): the test now uses a persistent inbox
  with a shared cursor.

Not tested (needs wang's accounts): a real Twilio call end to end, Gemini
mode against a live key (code path is exercised only in structure — the
fallback path is what's verified), ElevenLabs/Google voice availability on
the actual Twilio account.

## Doc sources used (Twilio official)

- WebSocket message protocol (setup/prompt/dtmf/interrupt/text/play/
  sendDigits/language/config/end, error codes):
  https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- TwiML `<ConversationRelay>` reference (attributes, `<Language>` nouns,
  `multi` auto-detection requires Deepgram STT + ElevenLabs TTS, action
  callback payloads incl. HandoffData):
  https://www.twilio.com/docs/voice/twiml/connect/conversationrelay

Design consequences: default `RELAY_LANGUAGE_MODE=multi` uses exactly the
documented auto-detection pairing; `dual` mode is the Google-TTS fallback if
ElevenLabs isn't enabled on the account.

## Points of uncertainty (all env-overridable, flagged in README)

- ElevenLabs default voice ID `UgBBYS2sOqTuMpoF3BR0` is Twilio's documented
  default for Conversation Relay; custom voices need the account's
  ElevenLabs setup — change via `RELAY_VOICE_MULTI`.
- Google voice `id-ID-Standard-A` and Deepgram model `nova-3-general` are
  the standard documented choices; if the account rejects a combination
  (error 64101), adjust `RELAY_VOICE_ID` / `RELAY_SPEECH_MODEL` or switch
  to `multi` mode.
- Gemini default model `gemini-2.5-flash` via the OpenAI-compatible
  endpoint; change via `GEMINI_MODEL`.

## What remains for wang (nothing code-side)

1. Twilio account + voice-capable number; request the **$25 Conversation
   Relay promo code by Jan 22, 2027** (not available on trial accounts).
2. Deploy to any public host with `wss://` support; set `GEMINI_API_KEY`
   (his own key) + `PUBLIC_WSS_URL`.
3. Point the number's voice webhook at `POST https://<host>/twiml`; test call.
4. Devpost submission before **Jan 25, 2027, 5:00 PM PT**: description,
   public repo, phone number, <3 min YouTube demo video.
