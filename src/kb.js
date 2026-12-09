'use strict';

/**
 * Knowledge base access: clinic facts, FAQ matching, service matching,
 * plus the conversational slot parsing (day / time) and opening-hours
 * validation used by the booking flow in both LLM and fallback modes.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const raw = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'knowledge-base.json'), 'utf8')
);

function lowerFirst(s) {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

const TOKENS = {
  clinicName: config.clinicName,
  address: raw.clinic.address,
  landmark: raw.clinic.landmark,
  landmarkLower: lowerFirst(raw.clinic.landmark),
  landmarkId: raw.clinic.landmarkId || '',
  landmarkIdLower: lowerFirst(raw.clinic.landmarkId || ''),
  hoursTextEn: raw.clinic.hoursTextEn,
  hoursTextId: raw.clinic.hoursTextId,
  parkingEn: raw.clinic.parking,
};

function fill(text) {
  if (!text) return text;
  let out = text;
  // two passes so tokens inside token values (e.g. hours FAQ) also resolve
  for (let i = 0; i < 2; i += 1) {
    out = out.replace(/\{\{(\w+)\}\}/g, (m, key) =>
      Object.prototype.hasOwnProperty.call(TOKENS, key) ? TOKENS[key] : m
    );
  }
  return out;
}

const clinic = {
  ...raw.clinic,
  name: config.clinicName,
  hoursTextEn: fill(raw.clinic.hoursTextEn),
  hoursTextId: fill(raw.clinic.hoursTextId),
};

function normalize(text) {
  return ' ' + String(text || '').toLowerCase().replace(/\s+/g, ' ').trim() + ' ';
}

/** Match a FAQ entry by keyword. Returns { faq, answer } or null. */
function matchFaq(text, lang) {
  const t = normalize(text);
  // A question that names a specific service + price intent is handled by
  // the service matcher instead (more precise answer).
  for (const faq of raw.faqs) {
    const keys = lang === 'id' ? [...faq.keywordsId, ...faq.keywordsEn] : [...faq.keywordsEn, ...faq.keywordsId];
    for (const k of keys) {
      if (t.includes(' ' + k.toLowerCase()) || t.includes(k.toLowerCase() + ' ') || t.includes(k.toLowerCase())) {
        return { faq, answer: fill(lang === 'id' ? faq.answerId : faq.answerEn) };
      }
    }
  }
  return null;
}

/** Match a service mentioned in the text. Returns the service or null. */
function matchService(text) {
  const t = normalize(text);
  let best = null;
  let bestLen = 0;
  for (const svc of raw.services) {
    const keys = [...svc.keywordsEn, ...svc.keywordsId, svc.nameEn.toLowerCase(), svc.nameId.toLowerCase()];
    for (const k of keys) {
      if (k.length > bestLen && t.includes(k)) {
        best = svc;
        bestLen = k.length;
      }
    }
  }
  return best;
}

function getService(id) {
  return raw.services.find((s) => s.id === id) || null;
}

function serviceName(service, lang) {
  return lang === 'id' ? service.nameId : service.nameEn;
}

function listServices(lang) {
  return raw.services.map((s) => serviceName(s, lang));
}

/* ------------------------------------------------------------------ */
/* Day / time parsing                                                  */
/* ------------------------------------------------------------------ */

const DAY_NAMES = {
  en: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
  id: ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'],
};
// index: 0 = Sunday .. 6 = Saturday (matches Date.getDay())
const ID_DAY_INDEX = { minggu: 0, senin: 1, selasa: 2, rabu: 3, kamis: 4, jumat: 5, sabtu: 6 };

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/**
 * Parse a day reference ("tomorrow", "besok", "Saturday", "sabtu",
 * "next Monday") into a Date (local time, start of day). Returns null
 * when no day is mentioned.
 */
function parseDay(text, now = new Date()) {
  const t = normalize(text);
  const today = startOfDay(now);
  if (/\b(today|hari ini|sekarang)\b/.test(t)) return today;
  if (/\b(tomorrow|besok)\b/.test(t)) {
    const d = new Date(today); d.setDate(d.getDate() + 1); return d;
  }
  if (/\b(lusa|day after tomorrow)\b/.test(t)) {
    const d = new Date(today); d.setDate(d.getDate() + 2); return d;
  }
  for (let i = 0; i < 7; i += 1) {
    if (t.includes(' ' + DAY_NAMES.en[i] + ' ') || t.includes(' ' + DAY_NAMES.en[i] + ',')) {
      return nextWeekday(today, i);
    }
  }
  for (const [name, idx] of Object.entries(ID_DAY_INDEX)) {
    if (t.includes(' ' + name + ' ') || t.includes(' ' + name + ',')) {
      return nextWeekday(today, idx);
    }
  }
  return null;
}

function nextWeekday(from, dayIndex) {
  const d = new Date(from);
  let add = (dayIndex - d.getDay() + 7) % 7;
  if (add === 0) add = 7; // a named weekday means the coming one, not today
  d.setDate(d.getDate() + add);
  return d;
}

const ID_TIME_WORDS = { pagi: 'am', siang: 'pm-early', sore: 'pm', malam: 'pm-late' };

/**
 * Parse a time reference into { hour, minute } 24h, or null.
 * Handles: "10 am", "2:30 pm", "14:00", "jam 10", "pukul 14.00",
 * "jam setengah 3 sore" (Indonesian "half to" convention: setengah 3 = 2:30),
 * "jam 10 pagi", "10 in the morning".
 */
function parseTime(text) {
  const t = String(text || '').toLowerCase().replace(/\./g, ':');
  // Indonesian "setengah <n>" = (n-1):30
  let m = t.match(/setengah\s+(\d{1,2})(?:\s+(pagi|siang|sore|malam))?/);
  if (m) {
    let hour = parseInt(m[1], 10) - 1;
    const period = m[2];
    if (period === 'sore' || period === 'malam' || period === 'siang') {
      if (hour < 12) hour += 12;
    }
    return { hour, minute: 30 };
  }
  m = t.match(/(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|pagi|siang|sore|malam|in the morning|in the afternoon|in the evening)?/);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  const period = (m[3] || '').replace(/\./g, '');
  if (minute > 59 || hour > 24) return null;
  if (period === 'pm' || period === 'sore' || period === 'malam' || period === 'in the afternoon' || period === 'in the evening') {
    if (hour < 12) hour += 12;
  } else if (period === 'siang') {
    if (hour >= 1 && hour <= 4) hour += 12; // "jam 1 siang" = 13:00; "jam 11 siang" stays 11
  } else if (period === 'am' || period === 'pagi' || period === 'in the morning') {
    if (hour === 12) hour = 0;
  }
  if (hour > 23) return null;
  return { hour, minute };
}

/** Opening hours for a given date: { open: 'HH:MM', close: 'HH:MM' } or null when closed. */
function hoursForDate(date) {
  const day = date.getDay();
  if (day === 0) return null; // Sunday
  if (day === 6) return raw.clinic.hours.saturday.open ? { open: raw.clinic.hours.saturday.open, close: raw.clinic.hours.saturday.close } : null;
  return { open: raw.clinic.hours.weekday.open, close: raw.clinic.hours.weekday.close };
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Validate a booking slot against opening hours. Returns { ok } or { ok:false, reason }. */
function validateSlot(date, time) {
  const hours = hoursForDate(date);
  if (!hours) return { ok: false, reason: 'closed-day' };
  const mins = time.hour * 60 + time.minute;
  if (mins < toMinutes(hours.open) || mins >= toMinutes(hours.close)) {
    return { ok: false, reason: 'outside-hours', hours };
  }
  return { ok: true, hours };
}

function formatDayLabel(date, lang, now = new Date()) {
  const today = startOfDay(now);
  const target = startOfDay(date);
  const diff = Math.round((target - today) / 86400000);
  if (lang === 'id') {
    if (diff === 0) return 'hari ini';
    if (diff === 1) return 'besok';
    const name = DAY_NAMES.id[date.getDay()];
    return `${name}, ${date.getDate()} ${ID_MONTHS[date.getMonth()]}`;
  }
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  const name = DAY_NAMES.en[date.getDay()];
  const cap = name.charAt(0).toUpperCase() + name.slice(1);
  return `${cap}, ${EN_MONTHS[date.getMonth()]} ${date.getDate()}`;
}

const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ID_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function formatTimeLabel(time, lang) {
  if (lang === 'id') return formatTimeLabelId(time);
  const { hour, minute } = time;
  const period = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return minute ? `${h12}:${String(minute).padStart(2, '0')} ${period}` : `${h12} ${period}`;
}

function formatTimeLabelId(time) {
  const { hour, minute } = time;
  const period = hour < 11 ? 'pagi' : hour < 15 ? 'siang' : hour < 19 ? 'sore' : 'malam';
  return minute
    ? `jam ${hour}:${String(minute).padStart(2, '0')} ${period}`
    : `jam ${hour} ${period}`;
}

module.exports = {
  clinic,
  services: raw.services,
  matchFaq,
  matchService,
  getService,
  serviceName,
  listServices,
  parseDay,
  parseTime,
  hoursForDate,
  validateSlot,
  formatDayLabel,
  formatTimeLabel,
  formatTimeLabelId,
  DAY_NAMES,
};
