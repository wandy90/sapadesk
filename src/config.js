'use strict';

/**
 * Minimal .env loader (no dotenv dependency) + central config.
 * Real environment variables always win over values in .env.
 */
const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  let raw;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return; // no .env file — fine, rely on real env vars
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

function str(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

const config = {
  port: parseInt(str('PORT', '3000'), 10),
  host: str('HOST', '0.0.0.0'),

  // Full public wss URL of the Conversation Relay endpoint, e.g.
  // wss://your-host.example.com/relay — if empty, the server derives it
  // from the incoming /twiml request Host header.
  publicWssUrl: str('PUBLIC_WSS_URL', ''),
  relayPath: str('RELAY_PATH', '/relay'),

  // LLM (Google Gemini). If GEMINI_API_KEY is empty the agent runs in
  // scripted fallback mode — the demo still works end to end.
  geminiApiKey: str('GEMINI_API_KEY', ''),
  geminiModel: str('GEMINI_MODEL', 'gemini-2.5-flash'),
  geminiBaseUrl: str(
    'GEMINI_BASE_URL',
    'https://generativelanguage.googleapis.com/v1beta/openai'
  ),

  // Demo business persona
  clinicName: str('CLINIC_NAME', 'Sapa Dental Studio'),
  clinicShortName: str('CLINIC_SHORT_NAME', 'Sapa Dental'),
  agentName: str('AGENT_NAME', 'Sapa'),

  // Conversation Relay session defaults (all overridable)
  // RELAY_LANGUAGE_MODE:
  //   "multi" (default) — Twilio automatic language detection: Deepgram STT
  //     with transcriptionLanguage="multi" + ElevenLabs multilingual TTS.
  //     This is Twilio's documented pairing for auto-detection.
  //   "dual" — two <Language> nouns (en-US + id-ID) with Google TTS; the
  //     app switches the session language itself when it detects a change.
  relayLanguageMode: str('RELAY_LANGUAGE_MODE', 'multi'),
  relayVoiceMulti: str('RELAY_VOICE_MULTI', 'UgBBYS2sOqTuMpoF3BR0'),
  relayTtsProvider: str('RELAY_TTS_PROVIDER', 'Google'),
  relayVoiceEn: str('RELAY_VOICE_EN', 'en-US-Neural2-F'),
  relayVoiceId: str('RELAY_VOICE_ID', 'id-ID-Standard-A'),
  relayTranscriptionProvider: str('RELAY_TRANSCRIPTION_PROVIDER', 'Deepgram'),
  relaySpeechModel: str('RELAY_SPEECH_MODEL', 'nova-3-general'),
  welcomeGreeting: str(
    'WELCOME_GREETING',
    '' // empty → server builds a greeting from CLINIC_NAME
  ),

  // Optional Twilio webhook signature validation for POST /twiml.
  // Leave TWILIO_AUTH_TOKEN empty to skip validation (fine for local demos).
  twilioAuthToken: str('TWILIO_AUTH_TOKEN', ''),

  // Call record persistence: JSON file path. DATA_FILE=none → in-memory
  // only. Default: data/calls.json inside the project.
  dataFile: (() => {
    const v = str('DATA_FILE', '');
    if (v === 'none') return '';
    if (v) return v;
    return path.join(__dirname, '..', 'data', 'calls.json');
  })(),
};

config.llmEnabled = Boolean(config.geminiApiKey);

module.exports = config;
