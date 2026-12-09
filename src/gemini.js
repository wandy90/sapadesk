'use strict';

/**
 * Google Gemini client via its OpenAI-compatible chat completions
 * endpoint (https://generativelanguage.googleapis.com/v1beta/openai).
 * The API key comes only from the GEMINI_API_KEY env var (see config.js).
 *
 * Exports:
 *   enabled()              → boolean
 *   chatComplete(messages) → full reply string (non-streaming)
 *   chatStream(messages, onChunk) → full reply string; onChunk(textPiece)
 *                            is called with sentence-sized pieces as they
 *                            become available, ideal for TTS streaming.
 */
const config = require('./config');

function enabled() {
  return Boolean(config.geminiApiKey);
}

async function callGemini(messages, { stream, onChunk }) {
  const url = `${config.geminiBaseUrl}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.geminiApiKey}`,
    },
    body: JSON.stringify({
      model: config.geminiModel,
      messages,
      stream: Boolean(stream),
      temperature: 0.6,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini API ${res.status}: ${body.slice(0, 300)}`);
  }

  if (!stream) {
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Gemini API returned no content');
    return content.trim();
  }

  // Streaming: parse OpenAI-style SSE chunks and re-emit sentence pieces
  // so the voice layer can start speaking before the reply is complete.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pending = '';
  let full = '';

  const flushSentences = (force = false) => {
    for (;;) {
      const m = pending.match(/^[\s\S]*?[.!?…]+["')\]]?\s+/);
      if (m) {
        onChunk(m[0]);
        pending = pending.slice(m[0].length);
        continue;
      }
      if (pending.length >= 160) {
        // No sentence boundary in a long stretch — break at a word edge.
        const cut = pending.lastIndexOf(' ', 160);
        const piece = cut > 40 ? pending.slice(0, cut + 1) : pending.slice(0, 160);
        onChunk(piece);
        pending = pending.slice(piece.length);
        continue;
      }
      break;
    }
    if (force && pending) {
      onChunk(pending);
      pending = '';
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const json = JSON.parse(payload);
        const delta = json?.choices?.[0]?.delta?.content || '';
        if (delta) {
          full += delta;
          pending += delta;
          flushSentences(false);
        }
      } catch {
        // ignore malformed SSE lines
      }
    }
  }
  flushSentences(true);
  return full.trim();
}

function chatComplete(messages) {
  return callGemini(messages, { stream: false });
}

function chatStream(messages, onChunk) {
  return callGemini(messages, { stream: true, onChunk });
}

module.exports = { enabled, chatComplete, chatStream };
