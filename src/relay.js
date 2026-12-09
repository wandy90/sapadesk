'use strict';

/**
 * Twilio Conversation Relay WebSocket handler.
 *
 * Protocol (per Twilio's official docs — see README for links):
 *   Twilio → app:  setup / prompt / dtmf / interrupt / info / error
 *   App → Twilio:  text (token, last) / play / sendDigits / language /
 *                  config / end (handoffData)
 *
 * Behaviour notes:
 *  - Only final prompts (last=true) are answered; partial prompts are
 *    ignored (partialPrompts is off in our TwiML anyway).
 *  - Replies stream out as `text` tokens with a one-chunk delay so the
 *    final token of a turn correctly carries last=true.
 *  - An `interrupt` message cancels the in-flight turn and trims the
 *    stored assistant reply to what the caller actually heard
 *    (utteranceUntilInterrupt), keeping the LLM's context honest.
 *  - When the engine reports a human handoff, we speak the explanation
 *    first, then send `end` with handoffData so a production deployment
 *    can route the <Connect> action callback to a real transfer.
 *  - Language: in "multi" mode the first text token of each reply carries
 *    lang="multi" (ElevenLabs detects the reply language from the text).
 *    In "dual" mode we send a `language` switch message whenever the
 *    engine's active language changes, and tag the first token with the
 *    concrete BCP-47 code.
 */
const { WebSocketServer } = require('ws');
const config = require('./config');
const { ConversationEngine } = require('./engine');

const LANG_BCP47 = { en: 'en-US', id: 'id-ID' };

function createRelayServer() {
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => handleConnection(ws));
  return wss;
}

function handleConnection(ws) {
  let engine = null;
  let sessionId = null;
  let activeLang = 'en-US'; // session's current STT/TTS language (dual mode)
  let turnSeq = 0;
  let lastInterrupt = null;
  let chain = Promise.resolve();

  const send = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  const sendText = (token, last, firstTokenLang) => {
    const msg = { type: 'text', token, last: Boolean(last) };
    if (firstTokenLang) msg.lang = firstTokenLang;
    send(msg);
  };

  async function runTurn(promptMsg) {
    const myTurn = ++turnSeq;
    const cancelled = () => myTurn !== turnSeq;
    let held = null;
    let firstFlush = true;

    const firstTokenLang = () => {
      if (config.relayLanguageMode === 'multi') return 'multi';
      return LANG_BCP47[engine.lang] || 'en-US';
    };

    const flush = (last) => {
      if (held === null) return;
      // In dual mode, switch the session language before speaking a reply
      // in a new language (both languages are declared in the TwiML).
      if (config.relayLanguageMode === 'dual') {
        const want = LANG_BCP47[engine.lang] || 'en-US';
        if (want !== activeLang) {
          send({ type: 'language', ttsLanguage: want, transcriptionLanguage: want });
          activeLang = want;
        }
      }
      sendText(held, last, firstFlush ? firstTokenLang() : null);
      firstFlush = false;
      held = null;
    };

    try {
      for await (const chunk of engine.handleUserText(promptMsg.voicePrompt || '', {
        langHint: promptMsg.lang || null,
      })) {
        if (cancelled()) break;
        if (held !== null) flush(false);
        held = chunk;
      }
    } catch (err) {
      console.error('[relay] turn error:', err.message);
    }
    if (cancelled() && lastInterrupt) {
      engine.noteInterrupt(lastInterrupt);
      lastInterrupt = null;
      return; // Twilio already stopped playback; stay silent
    }
    flush(true);

    if (engine.handoffRequested) {
      send({
        type: 'end',
        handoffData: JSON.stringify({
          reasonCode: 'live-agent-handoff',
          reason: 'The caller asked to speak to a human. Demo build: no live transfer target configured.',
        }),
      });
    } else if (engine.ended) {
      send({
        type: 'end',
        handoffData: JSON.stringify({ reasonCode: 'conversation-complete', reason: 'Caller said goodbye.' }),
      });
    }
  }

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      console.warn('[relay] ignoring non-JSON message');
      return;
    }

    switch (msg.type) {
      case 'setup': {
        sessionId = msg.sessionId || null;
        engine = new ConversationEngine({
          channel: 'voice',
          from: msg.from || '',
          to: msg.to || '',
          callSid: msg.callSid || '',
        });
        // The welcome greeting is spoken by Twilio from the TwiML; record
        // it so transcripts and summaries are complete.
        const greeting = engine.greetingText();
        engine.transcript.push({ speaker: 'agent', text: greeting });
        engine.history.push({ role: 'assistant', content: greeting });
        console.log(
          `[relay] setup callSid=${msg.callSid || '?'} from=${msg.from || '?'} session=${sessionId || '?'}`
        );
        break;
      }
      case 'prompt': {
        if (!engine) return;
        if (msg.last === false) return; // partial prompt — wait for the final one
        chain = chain.then(() => runTurn(msg)).catch((err) => console.error('[relay]', err));
        break;
      }
      case 'interrupt': {
        if (!engine) return;
        turnSeq += 1; // cancel any in-flight reply
        lastInterrupt = msg.utteranceUntilInterrupt || null;
        engine.noteInterrupt(msg.utteranceUntilInterrupt);
        console.log(`[relay] interrupt after ${msg.durationUntilInterruptMs || 0}ms`);
        break;
      }
      case 'dtmf': {
        if (!engine) return;
        chain = chain
          .then(() => {
            const reply = engine.handleDtmf(msg.digit);
            if (reply) sendText(reply, true, null);
          })
          .catch((err) => console.error('[relay]', err));
        break;
      }
      case 'info': {
        console.log('[relay] info:', JSON.stringify(msg.value || msg.name || msg));
        break;
      }
      case 'error': {
        console.error('[relay] Conversation Relay error:', msg.description || JSON.stringify(msg));
        break;
      }
      default: {
        console.log('[relay] ignoring message type:', msg.type);
      }
    }
  });

  ws.on('close', async () => {
    if (engine) {
      const record = await engine.finalize('hangup');
      if (record) console.log(`[relay] call stored: ${record.id} — ${record.summary}`);
    }
  });

  ws.on('error', (err) => {
    console.error('[relay] websocket error:', err.message);
  });
}

module.exports = { createRelayServer };
