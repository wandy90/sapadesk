'use strict';

/**
 * SapaDesk HTTP + WebSocket server.
 *
 * Routes:
 *   GET  /health          → JSON health + mode (llm | fallback)
 *   GET|POST /twiml       → TwiML <Connect><ConversationRelay> for Twilio
 *   POST /twiml/action    → <Connect> action callback (logs handoff data,
 *                           returns a polite closing TwiML)
 *   GET  /                → dashboard (call summaries + bookings)
 *   GET  /chat            → text-chat test page (same engine, no phone)
 *   POST /api/chat        → { sessionId?, message } → { reply, ... }
 *   POST /api/chat/end    → finalize a chat session into a stored record
 *   GET  /api/calls       → stored call/chat records as JSON
 *   WS   /relay           → Conversation Relay WebSocket endpoint
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const langLib = require('./language');
const { ConversationEngine } = require('./engine');
const { createRelayServer } = require('./relay');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const chatSessions = new Map();

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function deriveWssUrl(req) {
  if (config.publicWssUrl) return config.publicWssUrl;
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const wsProto = proto === 'http' ? 'ws' : 'wss';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`;
  return `${wsProto}://${host}${config.relayPath}`;
}

function deriveHttpsBase(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function buildTwiml(req) {
  const wssUrl = deriveWssUrl(req);
  const greeting =
    config.welcomeGreeting ||
    langLib.strings('en').greeting(config.clinicName, config.agentName);
  const hints = `${config.clinicName}, scaling, cleaning, whitening, braces, behel, karang gigi, tambal gigi, cabut gigi, booking`;
  const attrs = [
    `url="${escapeXml(wssUrl)}"`,
    `welcomeGreeting="${escapeXml(greeting)}"`,
    'dtmfDetection="true"',
    'interruptible="any"',
    `hints="${escapeXml(hints)}"`,
  ];

  let languageChildren = '';
  if (config.relayLanguageMode === 'multi') {
    // Twilio's documented auto-detection pairing: Deepgram STT with
    // transcriptionLanguage="multi" + ElevenLabs multilingual TTS.
    attrs.push(
      'ttsProvider="ElevenLabs"',
      `voice="${escapeXml(config.relayVoiceMulti)}"`,
      'ttsLanguage="multi"',
      `transcriptionProvider="${escapeXml(config.relayTranscriptionProvider)}"`,
      'transcriptionLanguage="multi"',
      `speechModel="${escapeXml(config.relaySpeechModel)}"`
    );
  } else {
    // "dual": declare both languages; the app switches between them.
    attrs.push(
      'language="en-US"',
      `ttsProvider="${escapeXml(config.relayTtsProvider)}"`,
      `voice="${escapeXml(config.relayVoiceEn)}"`,
      `transcriptionProvider="${escapeXml(config.relayTranscriptionProvider)}"`,
      `speechModel="${escapeXml(config.relaySpeechModel)}"`
    );
    languageChildren = [
      `<Language code="en-US" ttsProvider="${escapeXml(config.relayTtsProvider)}" voice="${escapeXml(config.relayVoiceEn)}" transcriptionProvider="${escapeXml(config.relayTranscriptionProvider)}" speechModel="${escapeXml(config.relaySpeechModel)}" />`,
      `<Language code="id-ID" ttsProvider="${escapeXml(config.relayTtsProvider)}" voice="${escapeXml(config.relayVoiceId)}" transcriptionProvider="${escapeXml(config.relayTranscriptionProvider)}" speechModel="${escapeXml(config.relaySpeechModel)}" />`,
    ].join('');
  }

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<Response><Connect action="/twiml/action" method="POST">` +
    `<ConversationRelay ${attrs.join(' ')}>${languageChildren}</ConversationRelay>` +
    '</Connect></Response>'
  );
}

/** Twilio request signature validation (only when TWILIO_AUTH_TOKEN is set). */
function validTwilioSignature(req, url, params) {
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return false;
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  const expected = crypto
    .createHmac('sha1', config.twilioAuthToken)
    .update(Buffer.from(data, 'utf-8'))
    .digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendFile(res, filename, contentType) {
  fs.readFile(path.join(PUBLIC_DIR, filename), (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'sapadesk',
      clinic: config.clinicName,
      mode: config.llmEnabled ? 'llm' : 'fallback',
      model: config.llmEnabled ? config.geminiModel : null,
      relayPath: config.relayPath,
      languageMode: config.relayLanguageMode,
      storedCalls: store.listRecords().length,
      uptimeSec: Math.round(process.uptime()),
    });
  }

  if (pathname === '/twiml') {
    let params = {};
    if (req.method === 'POST') {
      const body = await readBody(req);
      params = Object.fromEntries(new URLSearchParams(body));
      if (config.twilioAuthToken) {
        const publicUrl = `${deriveHttpsBase(req)}/twiml`;
        if (!validTwilioSignature(req, publicUrl, params)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          return res.end('Invalid Twilio signature');
        }
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    return res.end(buildTwiml(req));
  }

  if (pathname === '/twiml/action' && req.method === 'POST') {
    const body = await readBody(req);
    const params = Object.fromEntries(new URLSearchParams(body));
    console.log(
      `[twiml/action] session=${params.SessionStatus || '?'} handoff=${params.HandoffData || '(none)'}`
    );
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    return res.end(
      '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Thank you for calling. Goodbye.</Say><Hangup/></Response>'
    );
  }

  if (pathname === '/' || pathname === '/dashboard') {
    return sendFile(res, 'dashboard.html', 'text/html; charset=utf-8');
  }
  if (pathname === '/chat') {
    return sendFile(res, 'chat.html', 'text/html; charset=utf-8');
  }

  if (pathname === '/api/calls' && req.method === 'GET') {
    return sendJson(res, 200, { calls: store.listRecords() });
  }

  if (pathname === '/api/chat' && req.method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    const message = String(payload.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'message is required' });

    let sessionId = payload.sessionId;
    let engine = sessionId ? chatSessions.get(sessionId) : null;
    if (!engine) {
      engine = new ConversationEngine({ channel: 'chat', from: 'web-chat' });
      sessionId = engine.id;
      chatSessions.set(sessionId, engine);
      if (chatSessions.size > 200) {
        // drop the oldest session to bound memory
        const oldest = chatSessions.keys().next().value;
        chatSessions.delete(oldest);
      }
    }

    const reply = await engine.replyTo(message, { langHint: payload.lang || null });
    const response = {
      sessionId,
      reply,
      language: engine.lang,
      mode: engine.mode,
      handoffRequested: engine.handoffRequested,
      ended: engine.ended,
      booking: engine.booking,
    };
    if (engine.ended || engine.handoffRequested) {
      const record = await engine.finalize(engine.handoffRequested ? 'handoff' : 'chat-ended');
      response.recordId = record ? record.id : null;
      chatSessions.delete(sessionId);
    }
    return sendJson(res, 200, response);
  }

  if (pathname === '/api/chat/end' && req.method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    const engine = chatSessions.get(payload.sessionId);
    if (!engine) return sendJson(res, 404, { error: 'session not found' });
    const record = await engine.finalize('chat-ended');
    chatSessions.delete(payload.sessionId);
    return sendJson(res, 200, { record });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('Not found');
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[server] request error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  });
});

const relayWss = createRelayServer();
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === config.relayPath) {
    relayWss.handleUpgrade(req, socket, head, (ws) => {
      relayWss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    console.log(`SapaDesk listening on http://${config.host}:${config.port}`);
    console.log(`  mode: ${config.llmEnabled ? `LLM (${config.geminiModel})` : 'fallback (no GEMINI_API_KEY)'}`);
    console.log(`  TwiML:  POST /twiml   Relay WS: ${config.relayPath}   Dashboard: /   Chat test: /chat`);
  });
}

module.exports = { server, buildTwiml };
