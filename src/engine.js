'use strict';

/**
 * SapaDesk conversation engine — shared by the voice relay (Twilio
 * Conversation Relay) and the HTTP text-chat test page, so both channels
 * behave identically.
 *
 * Design:
 *  - Deterministic flows (booking, leave-a-message, human handoff,
 *    cancellation) run as a code state machine in BOTH modes, so the
 *    structured records are always reliable.
 *  - FAQ answers come from the local knowledge base (fast, grounded).
 *  - Everything else goes to Gemini when GEMINI_API_KEY is set, with the
 *    clinic facts injected into the system prompt; without a key (or on
 *    LLM error) a scripted fallback answers instead.
 *  - Language: English / Bahasa Indonesia, detected from the caller's
 *    first utterance (or the `lang` field on Twilio prompt messages) and
 *    switchable at any time by explicit request.
 */
const config = require('./config');
const kb = require('./kb');
const gemini = require('./gemini');
const store = require('./store');
const lang = require('./language');

const BOOK_WORDS = [
  'book', 'booking', 'appointment', 'make an appointment', 'schedule',
  'reserve', 'reservation', 'daftar', 'janji', 'booking', 'reservasi',
  'bikin janji', 'buat janji', 'mau periksa', 'mau scaling', 'mau tambal',
];
const MESSAGE_WORDS = [
  'leave a message', 'take a message', 'leave message', 'titip pesan',
  'tinggalkan pesan', 'sampaikan pesan', 'titipkan pesan',
];
const HUMAN_WORDS = [
  'human', 'real person', 'actual person', 'speak to someone', 'talk to someone',
  'speak to a person', 'talk to a person', 'representative', 'operator',
  'receptionist', 'customer service', 'live agent', 'real agent',
  'bicara dengan orang', 'bicara sama orang', 'manusia', 'staf', 'staff',
  'orang asli', 'resepsionis', 'customer service', 'bicara dengan staf',
];
const CANCEL_WORDS = [
  'cancel', 'reschedule', 'change my appointment', 'move my appointment',
  'batalkan', 'batal', 'ganti jadwal', 'ubah jadwal', 'jadwal ulang',
];
const GOODBYE_PATTERNS = [
  /^(bye|goodbye|good bye|see you)/i,
  /that'?s all/i,
  /that is all/i,
  /itu saja/i,
  /cukup sekian/i,
  /sampai jumpa/i,
  /dadah/i,
  /no,? thank/i,
  /tidak,? terima kasih/i,
];
const THANKS_PATTERNS = [/^thank/i, /^terima kasih/i, /^makasih/i, /^thanks/i];

function containsAny(text, phrases) {
  const t = ' ' + text.toLowerCase() + ' ';
  return phrases.some((p) => t.includes(p));
}

function extractName(text) {
  let t = String(text || '').trim();
  t = t.replace(/^(my name is|i am|i'm|this is|nama saya|saya bernama|nama aku|saya|aku)\s+/i, '');
  t = t.replace(/^(mr\.?|mrs\.?|ms\.?|miss|bapak|ibu|pak|bu|mas|mbak|kak)\s+/i, (m) => m);
  t = t.split(/[.,!]/)[0].trim();
  const words = t.split(/\s+/).filter(Boolean).slice(0, 4);
  if (!words.length) return null;
  const name = words.join(' ');
  if (name.length < 2 || /^\d+$/.test(name)) return null;
  return name.replace(/\b\w/g, (c) => c.toUpperCase());
}

let idCounter = 0;
function nextId(prefix) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

class ConversationEngine {
  constructor({ channel = 'voice', from = '', to = '', callSid = '' } = {}) {
    this.channel = channel;
    this.from = from;
    this.to = to;
    this.callSid = callSid;
    this.id = nextId(channel === 'voice' ? 'call' : 'chat');
    this.startedAt = new Date();
    this.lang = 'en';
    this.langLocked = false;
    this.history = []; // { role: 'user'|'assistant', content }
    this.transcript = []; // { speaker: 'caller'|'agent', text }
    this.intents = [];
    this.flow = null; // booking / message state machine
    this.booking = null;
    this.messageRecord = null;
    this.handoffRequested = false;
    this.ended = false;
    this.finalized = false;
    this.dtmfCount = 0;
    this.llmUsed = false;
  }

  get mode() {
    return gemini.enabled() ? 'llm' : 'fallback';
  }

  S() {
    return lang.strings(this.lang);
  }

  greetingText() {
    return this.S().greeting(config.clinicName, config.agentName);
  }

  noteIntent(intent) {
    if (!this.intents.includes(intent)) this.intents.push(intent);
  }

  /* ------------------------------------------------------------ */
  /* Main entry: yields reply text chunks for one caller utterance */
  /* ------------------------------------------------------------ */
  async *handleUserText(text, { langHint = null } = {}) {
    const utterance = String(text || '').trim();
    let reply = '';
    const emit = (chunk) => {
      if (chunk) reply += chunk;
      return chunk;
    };
    try {
      if (!utterance) return;
      this.history.push({ role: 'user', content: utterance });
      this.transcript.push({ speaker: 'caller', text: utterance });

      if (this.ended) {
        yield emit(this.S().stillThere);
        return;
      }

      // Explicit language switch wins over detection.
      const explicit = lang.explicitLanguageRequest(utterance);
      if (explicit && explicit !== this.lang) {
        this.lang = explicit;
        this.langLocked = true;
        yield emit(this.S().switched);
        return;
      }
      if (!this.langLocked) {
        const detected = lang.detectLanguage(utterance, langHint);
        if (detected) {
          this.lang = detected;
          this.langLocked = true;
        }
      } else if (langHint) {
        const hinted = lang.detectLanguage('', langHint);
        if (hinted && hinted !== this.lang && !this.flow) {
          // Trust Twilio's per-utterance detection when not mid-flow.
          this.lang = hinted;
        }
      }

      // Active deterministic flow consumes the utterance first.
      if (this.flow) {
        yield emit(this.handleFlow(utterance));
        return;
      }

      // Human handoff
      if (containsAny(utterance, HUMAN_WORDS)) {
        this.noteIntent('human-handoff');
        this.handoffRequested = true;
        yield emit(this.S().handoff);
        return;
      }

      // Cancellation / reschedule of a booking made on this call
      if (containsAny(utterance, CANCEL_WORDS)) {
        this.noteIntent('cancel');
        if (this.booking && this.booking.status === 'confirmed') {
          this.booking.status = 'cancelled';
          yield emit(this.S().cancelDone);
        } else {
          yield emit(this.S().cancelNone);
        }
        return;
      }

      // Goodbye
      if (GOODBYE_PATTERNS.some((re) => re.test(utterance))) {
        this.noteIntent('goodbye');
        this.ended = true;
        yield emit(this.S().goodbye);
        return;
      }

      // Booking flow
      if (containsAny(utterance, BOOK_WORDS) || this.looksLikeBooking(utterance)) {
        this.noteIntent('booking');
        yield emit(this.startBooking(utterance));
        return;
      }

      // Leave a message
      if (containsAny(utterance, MESSAGE_WORDS)) {
        this.noteIntent('message');
        this.flow = { type: 'message', step: 'text', slots: {} };
        yield emit(this.S().askMessage);
        return;
      }

      // Service-specific price / info (more precise than generic FAQ)
      const service = kb.matchService(utterance);
      const faqHit = kb.matchFaq(utterance, this.lang);
      const priceIntent = /(how much|price|cost|berapa|harga|biaya|tarif)/i.test(utterance);
      if (service && priceIntent) {
        this.noteIntent(`faq:price:${service.id}`);
        yield emit(this.S().priceAnswer(service));
        return;
      }
      if (faqHit) {
        this.noteIntent(`faq:${faqHit.faq.id}`);
        yield emit(faqHit.answer);
        return;
      }
      if (service && /(what|info|tell|apa|info)/i.test(utterance)) {
        this.noteIntent(`faq:service:${service.id}`);
        yield emit(this.S().serviceBookPrompt(service));
        return;
      }

      // Thanks
      if (THANKS_PATTERNS.some((re) => re.test(utterance)) && utterance.split(/\s+/).length <= 5) {
        yield emit(this.S().youreWelcome);
        return;
      }

      // Free-form: LLM if available, else scripted fallback.
      if (gemini.enabled()) {
        this.llmUsed = true;
        this.noteIntent('llm-chat');
        try {
          const messages = this.buildLlmMessages();
          // Bridge Gemini's sentence-piece callback into this generator so
          // the transport can start speaking before the reply completes.
          const pieces = [];
          let notify = null;
          const wake = () => {
            if (notify) {
              const n = notify;
              notify = null;
              n();
            }
          };
          const streamDone = gemini
            .chatStream(messages, (piece) => {
              pieces.push(piece);
              wake();
            })
            .then(() => ({ ok: true }))
            .catch((err) => ({ ok: false, err }));
          let idx = 0;
          let finished = false;
          while (!finished) {
            if (idx < pieces.length) {
              yield emit(pieces[idx]);
              idx += 1;
              continue;
            }
            const res = await Promise.race([
              streamDone,
              new Promise((resolve) => {
                notify = resolve;
              }).then(() => null),
            ]);
            if (res && res.ok === false) throw res.err;
            if (res && res.ok === true) finished = true;
          }
          while (idx < pieces.length) {
            yield emit(pieces[idx]);
            idx += 1;
          }
          return;
        } catch (err) {
          console.error('[engine] Gemini error, using fallback:', err.message);
          if (!reply) yield emit(this.S().fallbackUnknown);
          return;
        }
      }

      yield emit(this.S().fallbackUnknown);
    } finally {
      if (reply) {
        this.history.push({ role: 'assistant', content: reply });
        this.transcript.push({ speaker: 'agent', text: reply });
      }
    }
  }

  /** Convenience: run one utterance and return the whole reply string. */
  async replyTo(text, opts) {
    let out = '';
    for await (const chunk of this.handleUserText(text, opts)) out += chunk;
    return out;
  }

  looksLikeBooking(text) {
    // e.g. "cleaning tomorrow at 10" — service + day/time without the
    // word "book" still reads as a booking request.
    const svc = kb.matchService(text);
    if (!svc) return false;
    return Boolean(kb.parseDay(text) || kb.parseTime(text));
  }

  /* ------------------------------------------------------------ */
  /* Booking state machine                                         */
  /* ------------------------------------------------------------ */
  startBooking(utterance) {
    const slots = {};
    const nameMatch = utterance.match(/(?:my name is|nama saya|i am|i'm)\s+([A-Za-z]+(?:\s+[A-Za-z]+){0,2})/i);
    if (nameMatch) {
      const n = extractName(nameMatch[0]);
      if (n) slots.name = n;
    }
    const svc = kb.matchService(utterance);
    if (svc) slots.serviceId = svc.id;
    const day = kb.parseDay(utterance);
    if (day) slots.date = day;
    const time = kb.parseTime(utterance);
    if (time) slots.time = time;
    this.flow = { type: 'booking', step: 'name', slots };
    return this.promptForMissing(true);
  }

  bookingSummary(slots) {
    const service = kb.getService(slots.serviceId);
    return {
      name: slots.name,
      serviceName: service ? kb.serviceName(service, this.lang) : '',
      dayLabel: kb.formatDayLabel(slots.date, this.lang),
      timeLabel: kb.formatTimeLabel(slots.time, this.lang),
    };
  }

  /** Decide the next booking prompt from the slots collected so far. */
  promptForMissing(first = false) {
    const f = this.flow;
    const S = this.S();
    const slots = f.slots;

    if (slots.date && slots.date.getDay() === 0) {
      slots.date = null;
      if (!slots.time) f.step = 'day';
      return S.closedSunday + ' ' + S.askDayAgain;
    }
    if (slots.date && slots.time) {
      const v = kb.validateSlot(slots.date, slots.time);
      if (!v.ok && v.reason === 'outside-hours') {
        const badLabel = kb.formatTimeLabel(slots.time, this.lang);
        slots.time = null;
        f.step = 'time';
        return S.outsideHours(badLabel) + ' ' + S.askTime(kb.formatDayLabel(slots.date, this.lang));
      }
    }
    if (!slots.name) {
      f.step = 'name';
      return S.askName;
    }
    if (!slots.serviceId) {
      f.step = 'service';
      return S.askService(slots.name);
    }
    if (!slots.date) {
      f.step = 'day';
      return S.askDay(kb.serviceName(kb.getService(slots.serviceId), this.lang));
    }
    if (!slots.time) {
      f.step = 'time';
      return S.askTime(kb.formatDayLabel(slots.date, this.lang));
    }
    f.step = 'confirm';
    return S.confirmBooking(this.bookingSummary(slots));
  }

  handleFlow(text) {
    const f = this.flow;
    const S = this.S();
    if (f.type === 'message') return this.handleMessageFlow(text);
    if (f.type !== 'booking') {
      this.flow = null;
      return S.fallbackUnknown;
    }
    const slots = f.slots;

    // Allow bailing out of the flow.
    if (containsAny(text, ['never mind', 'nevermind', 'forget it', 'nggak jadi', 'tidak jadi', 'batalkan saja'])) {
      this.flow = null;
      return S.bookingCancelled;
    }
    if (containsAny(text, HUMAN_WORDS)) {
      this.flow = null;
      this.noteIntent('human-handoff');
      this.handoffRequested = true;
      return S.handoff;
    }

    switch (f.step) {
      case 'name': {
        const name = extractName(text);
        if (!name) return S.askNameAgain;
        slots.name = name;
        // The same utterance may also carry service/day/time.
        const svc = kb.matchService(text);
        if (svc && !slots.serviceId) slots.serviceId = svc.id;
        const day = kb.parseDay(text);
        if (day && !slots.date) slots.date = day;
        const time = kb.parseTime(text);
        if (time && !slots.time) slots.time = time;
        return this.promptForMissing();
      }
      case 'service': {
        const svc = kb.matchService(text);
        if (!svc) return S.askServiceAgain;
        slots.serviceId = svc.id;
        const day = kb.parseDay(text);
        if (day && !slots.date) slots.date = day;
        const time = kb.parseTime(text);
        if (time && !slots.time) slots.time = time;
        return this.promptForMissing();
      }
      case 'day': {
        const day = kb.parseDay(text);
        if (!day) return S.askDayAgain;
        slots.date = day;
        const time = kb.parseTime(text);
        if (time && !slots.time) slots.time = time;
        return this.promptForMissing();
      }
      case 'time': {
        const time = kb.parseTime(text);
        if (!time) return S.askTimeAgain;
        const v = kb.validateSlot(slots.date, time);
        if (!v.ok) {
          if (v.reason === 'closed-day') return S.closedSunday;
          return S.outsideHours(kb.formatTimeLabel(time, this.lang)) + ' ' + S.askTimeAgain;
        }
        slots.time = time;
        return this.promptForMissing();
      }
      case 'confirm': {
        if (lang.isYes(text)) {
          const service = kb.getService(slots.serviceId);
          this.booking = {
            name: slots.name,
            serviceId: slots.serviceId,
            serviceName: service ? service.nameEn : slots.serviceId,
            dateISO: slots.date.toISOString().slice(0, 10),
            dayLabel: kb.formatDayLabel(slots.date, 'en'),
            time: `${String(slots.time.hour).padStart(2, '0')}:${String(slots.time.minute).padStart(2, '0')}`,
            timeLabel: kb.formatTimeLabel(slots.time, 'en'),
            status: 'confirmed',
          };
          this.flow = null;
          return S.bookingDone(this.bookingSummary(slots));
        }
        if (lang.isNo(text)) {
          this.flow = null;
          return S.bookingCancelled;
        }
        return S.confirmBooking(this.bookingSummary(slots));
      }
      default:
        return this.promptForMissing();
    }
  }

  handleMessageFlow(text) {
    const f = this.flow;
    const S = this.S();
    if (f.step === 'text') {
      if (text.trim().length < 3) return S.askMessage;
      f.slots.text = text.trim();
      f.step = 'name';
      return S.askMessageName;
    }
    // step: name
    const name = extractName(text) || text.trim();
    this.messageRecord = {
      fromName: name,
      text: f.slots.text,
      at: new Date().toISOString(),
    };
    this.flow = null;
    return S.messageDone(name);
  }

  /* ------------------------------------------------------------ */
  /* DTMF + interrupt                                              */
  /* ------------------------------------------------------------ */
  handleDtmf(digit) {
    this.dtmfCount += 1;
    this.noteIntent('dtmf');
    if (this.dtmfCount === 1) return this.S().dtmfNote;
    return null; // stay silent on repeated keypresses
  }

  /** Trim the last assistant history entry to what the caller actually heard. */
  noteInterrupt(utteranceUntilInterrupt) {
    if (!utteranceUntilInterrupt) return;
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      if (this.history[i].role === 'assistant') {
        this.history[i] = { ...this.history[i], content: utteranceUntilInterrupt };
        break;
      }
    }
    for (let i = this.transcript.length - 1; i >= 0; i -= 1) {
      if (this.transcript[i].speaker === 'agent') {
        this.transcript[i] = { ...this.transcript[i], text: utteranceUntilInterrupt };
        break;
      }
    }
  }

  /* ------------------------------------------------------------ */
  /* LLM                                                           */
  /* ------------------------------------------------------------ */
  buildSystemPrompt() {
    const c = kb.clinic;
    const services = kb.services
      .map((s) => `- ${s.nameEn} (${s.nameId}): ${s.priceTextEn}, about ${s.durationMin} minutes`)
      .join('\n');
    const stateNotes = [];
    if (this.booking && this.booking.status === 'confirmed') {
      stateNotes.push(
        `The caller already booked ${this.booking.serviceName} on ${this.booking.dayLabel} at ${this.booking.timeLabel} under the name ${this.booking.name}.`
      );
    }
    if (this.messageRecord) stateNotes.push('The caller already left a message on this call.');
    return [
      `You are ${config.agentName}, the friendly virtual front desk of ${config.clinicName}, a dental clinic in Jakarta. You are speaking on a live phone call, so keep every reply short (1-3 sentences), warm, and easy to say out loud. Never use markdown, lists, or emojis.`,
      `Reply in ${this.lang === 'id' ? 'Bahasa Indonesia' : 'English'} unless the caller switches language.`,
      `Today is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`,
      `Clinic facts (never invent different facts):`,
      `Address: ${c.address}. Landmark: ${c.landmark}.`,
      `Hours: ${c.hoursTextEn}`,
      `Services and prices:\n${services}`,
      `Payment: cash, debit/credit cards, QRIS, bank transfer; installments for treatments above 2 million rupiah. Insurance: most major private insurers for reimbursement; no direct BPJS billing.`,
      `You can answer questions and chat. Bookings, cancellations, messages and human handoffs are handled by the system around you — if the caller asks for one of those, respond naturally and briefly; the system will take over the details.`,
      `If you do not know something, say so honestly and offer to take a message or connect them to a human. Never invent prices, doctor names, or availability.`,
      ...stateNotes,
    ].join('\n');
  }

  buildLlmMessages() {
    const messages = [{ role: 'system', content: this.buildSystemPrompt() }];
    for (const h of this.history.slice(-14)) messages.push({ role: h.role, content: h.content });
    return messages;
  }

  /* ------------------------------------------------------------ */
  /* Wrap-up                                                       */
  /* ------------------------------------------------------------ */
  buildTemplateSummary() {
    const parts = [];
    const topics = this.intents.filter((i) => i.startsWith('faq:')).map((i) => i.slice(4).replace(/:/g, ' '));
    if (topics.length) parts.push(`Asked about ${[...new Set(topics)].join(', ')}.`);
    if (this.booking) {
      parts.push(
        this.booking.status === 'confirmed'
          ? `Booked ${this.booking.serviceName} for ${this.booking.name} on ${this.booking.dayLabel} at ${this.booking.timeLabel}.`
          : `A booking for ${this.booking.name} was made and later cancelled.`
      );
    }
    if (this.messageRecord) {
      parts.push(`Left a message from ${this.messageRecord.fromName}: "${this.messageRecord.text}"`);
    }
    if (this.handoffRequested) parts.push('Requested a human callback (demo handoff).');
    if (!parts.length) parts.push('General conversation; no booking or message taken.');
    return parts.join(' ');
  }

  async finalize(reason = 'ended') {
    if (this.finalized) return null;
    this.finalized = true;
    let summary = this.buildTemplateSummary();
    if (gemini.enabled() && this.transcript.length > 1) {
      try {
        const transcriptText = this.transcript
          .map((t) => `${t.speaker === 'caller' ? 'Caller' : 'Agent'}: ${t.text}`)
          .join('\n');
        const llmSummary = await Promise.race([
          gemini.chatComplete([
            {
              role: 'system',
              content:
                'Summarize this clinic front-desk phone call in 1-2 short sentences for a staff dashboard. Mention what the caller wanted and any outcome (booking, message, handoff). Plain text only.',
            },
            { role: 'user', content: transcriptText.slice(0, 6000) },
          ]),
          new Promise((_, reject) => setTimeout(() => reject(new Error('summary timeout')), 10000)),
        ]);
        if (llmSummary) summary = llmSummary;
      } catch {
        // keep the template summary
      }
    }
    const endedAt = new Date();
    const record = {
      id: this.id,
      channel: this.channel,
      callSid: this.callSid || null,
      from: this.from || null,
      to: this.to || null,
      startedAt: this.startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationSec: Math.round((endedAt - this.startedAt) / 1000),
      endReason: reason,
      language: this.lang,
      mode: this.llmUsed ? 'llm' : 'fallback',
      intents: this.intents,
      transcript: this.transcript,
      booking: this.booking,
      message: this.messageRecord,
      handoffRequested: this.handoffRequested,
      summary,
    };
    store.addRecord(record);
    return record;
  }
}

function splitSentences(text) {
  const parts = [];
  const re = /[^.!?…]+[.!?…]+["')\]]?\s*|[^.!?…]+$/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const piece = m[0];
    if (piece.trim()) parts.push(piece);
  }
  return parts.length ? parts : [text];
}

module.exports = { ConversationEngine, splitSentences };
