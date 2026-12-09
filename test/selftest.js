'use strict';

/**
 * SapaDesk self-test (fallback mode — no Gemini key needed).
 *
 * Boots the real server on a scratch port with a temp data file, then:
 *   1. GET  /health
 *   2. POST /twiml                     → ConversationRelay TwiML + wss URL
 *   3. Text chat (EN): FAQ hours, FAQ price, full booking flow, saved record
 *   4. Text chat (ID): FAQ in Indonesian, full booking flow in Indonesian
 *   5. WebSocket: simulated Conversation Relay session
 *      (setup → prompt → interrupt → dtmf → human handoff → end)
 *
 * Run: npm test    Exit code 0 = all checks passed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

// Force fallback mode + isolated state BEFORE loading the server.
process.env.PORT = '3219';
process.env.HOST = '127.0.0.1';
process.env.GEMINI_API_KEY = '';
process.env.PUBLIC_WSS_URL = 'wss://example.test/relay';
process.env.DATA_FILE = path.join(os.tmpdir(), `sapadesk-selftest-${Date.now()}.json`);

const BASE = 'http://127.0.0.1:3219';
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function httpJson(method, urlPath, body) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json };
}

async function chat(sessionId, message) {
  const { json } = await httpJson('POST', '/api/chat', { sessionId, message });
  return json;
}

function makeInbox(ws) {
  // Persistent collector: waiters scan a shared inbox with a cursor, so a
  // message that arrives before its waiter attaches is never missed.
  const inbox = [];
  let cursor = 0;
  let notify = null;
  ws.on('message', (data) => {
    try { inbox.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    if (notify) { const n = notify; notify = null; n(); }
  });
  async function waitForMessage(predicate, timeoutMs = 9000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = cursor; i < inbox.length; i += 1) {
        if (predicate(inbox[i])) {
          cursor = i + 1;
          return inbox[i];
        }
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for websocket message');
      await Promise.race([
        new Promise((resolve) => { notify = resolve; }),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
  }
  return { waitForMessage };
}

async function collectTurn(waitForMessage) {
  // Collect text tokens until one arrives with last=true.
  const tokens = [];
  for (;;) {
    const msg = await waitForMessage((m) => m.type === 'text');
    tokens.push(msg);
    if (msg.last) break;
  }
  return tokens.map((t) => t.token).join('');
}

async function main() {
  const { server } = require('../src/server');
  await new Promise((resolve) => server.listen(3219, '127.0.0.1', resolve));
  console.log('SapaDesk self-test (fallback mode)\n----------------------------------');

  try {
    // 1. Health
    const health = await httpJson('GET', '/health');
    check('GET /health → 200 + fallback mode', health.status === 200 && health.json && health.json.mode === 'fallback');

    // 2. TwiML
    const twimlRes = await fetch(BASE + '/twiml', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    const twiml = await twimlRes.text();
    check('POST /twiml → ConversationRelay TwiML', twimlRes.status === 200 && twiml.includes('<ConversationRelay'));
    check('TwiML points at PUBLIC_WSS_URL', twiml.includes('wss://example.test/relay'));

    // 3. Text chat — English FAQ
    let s = await chat(null, 'What time do you open?');
    check('EN FAQ hours answered', /9 AM/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'How much is teeth whitening?');
    check('EN FAQ price answered', /1\.5 million/i.test(s.reply || ''), (s.reply || '').slice(0, 60));

    // 4. Text chat — English booking flow (Saturday is always an open day)
    s = await chat(null, 'I want to book a cleaning');
    check('EN booking asks name', /name/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'My name is Budi');
    check('EN booking asks day', /day/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Saturday');
    check('EN booking asks time', /time/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, '10 am');
    check('EN booking asks confirmation', /confirm|correct/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Yes');
    check('EN booking confirmed', /booked/i.test(s.reply || '') && s.booking && s.booking.status === 'confirmed',
      s.booking ? `${s.booking.serviceName} ${s.booking.dayLabel} ${s.booking.timeLabel}` : 'no booking');
    const ended = await httpJson('POST', '/api/chat/end', { sessionId: s.sessionId });
    check('EN chat end stores a record', Boolean(ended.json && ended.json.record && ended.json.record.booking));

    // 5. Text chat — Indonesian FAQ + booking flow
    s = await chat(null, 'Halo, jam berapa buka?');
    check('ID FAQ hours answered in Indonesian', s.language === 'id' && /jam 9 pagi/i.test(s.reply || ''),
      (s.reply || '').slice(0, 60));
    s = await chat(null, 'Saya mau booking scaling');
    check('ID booking asks name', /nama/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Nama saya Sari');
    check('ID booking asks day', /hari apa/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Sabtu');
    check('ID booking asks time', /jam berapa/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Jam 10 pagi');
    check('ID booking asks confirmation', /konfirmasi/i.test(s.reply || ''), (s.reply || '').slice(0, 60));
    s = await chat(s.sessionId, 'Iya');
    check('ID booking confirmed', /tercatat/i.test(s.reply || '') && s.booking && s.booking.status === 'confirmed',
      s.booking ? `${s.booking.serviceName} ${s.booking.dayLabel} ${s.booking.timeLabel}` : 'no booking');
    await httpJson('POST', '/api/chat/end', { sessionId: s.sessionId });

    // 6. Stored records visible via API (dashboard data source)
    const calls = await httpJson('GET', '/api/calls');
    const bookings = (calls.json?.calls || []).filter((c) => c.booking);
    check('GET /api/calls lists stored bookings', bookings.length >= 2, `${bookings.length} booking record(s)`);
    check('Stored summaries mention the booking', bookings.every((c) => /Booked/.test(c.summary || '')));

    // 7. Simulated Conversation Relay WebSocket session
    const ws = new WebSocket('ws://127.0.0.1:3219/relay');
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const { waitForMessage } = makeInbox(ws);
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-selftest', callSid: 'CA-selftest', from: '+6281200000000', to: '+62210000000', customParameters: {} }));

    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'What time do you open?', lang: 'en-US', last: true }));
    const faqReply = await collectTurn(waitForMessage);
    check('WS prompt → streamed text reply (last=true)', /9 AM/i.test(faqReply), faqReply.slice(0, 60));

    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'We are open Monday to Friday', durationUntilInterruptMs: 800 }));
    await new Promise((r) => setTimeout(r, 250));
    check('WS interrupt handled without crash', ws.readyState === WebSocket.OPEN);

    ws.send(JSON.stringify({ type: 'dtmf', digit: '1' }));
    const dtmfMsg = await waitForMessage((m) => m.type === 'text' && m.last === true);
    check('WS dtmf → spoken note', /keypad/i.test(dtmfMsg.token || ''), (dtmfMsg.token || '').slice(0, 60));

    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'I want to speak to a human', lang: 'en-US', last: true }));
    const handoffReply = await collectTurn(waitForMessage);
    check('WS handoff explained to caller', /transfer you|human/i.test(handoffReply), handoffReply.slice(0, 60));
    const endMsg = await waitForMessage((m) => m.type === 'end');
    check('WS handoff ends session with handoffData', /live-agent-handoff/.test(endMsg.handoffData || ''));
    ws.close();

    // Voice record should be stored on socket close.
    let voiceRecord = null;
    for (let i = 0; i < 10 && !voiceRecord; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const after = await httpJson('GET', '/api/calls');
      voiceRecord = (after.json?.calls || []).find((c) => c.channel === 'voice' && c.callSid === 'CA-selftest');
    }
    check('WS call stored with handoff flag', Boolean(voiceRecord && voiceRecord.handoffRequested),
      voiceRecord ? voiceRecord.summary.slice(0, 80) : 'record not found');
  } finally {
    server.close();
    try { fs.unlinkSync(process.env.DATA_FILE); } catch { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('----------------------------------');
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('FAILURES:', failed.map((f) => f.name).join(' | '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Self-test crashed:', err);
  process.exit(1);
});
