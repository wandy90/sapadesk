'use strict';

/**
 * Language detection (English / Bahasa Indonesia) and all spoken-string
 * templates for the scripted dialogue. The LLM path uses its own system
 * prompt, but deterministic flows (booking, messages, handoff) speak
 * through these templates in BOTH modes so behaviour stays predictable.
 */

const ID_WORDS = new Set([
  'saya', 'aku', 'mau', 'ingin', 'bisa', 'boleh', 'jam', 'berapa', 'harga',
  'di', 'mana', 'dimana', 'kapan', 'gigi', 'dokter', 'besok', 'hari',
  'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'jum\'at', 'sabtu', 'minggu',
  'pagi', 'siang', 'sore', 'malam', 'terima', 'kasih', 'halo', 'selamat',
  'nama', 'untuk', 'dengan', 'yang', 'dan', 'atau', 'tidak', 'nggak',
  'enggak', 'ada', 'ini', 'itu', 'tolong', 'pesan', 'janji', 'daftar',
  'buka', 'tutup', 'alamat', 'dimana', 'biaya', 'mahal', 'anak', 'sakit',
  'periksa', 'tambal', 'cabut', 'behel', 'karang', 'pembersihan', 'jadwal',
  'ganti', 'batal', 'orang', 'bicara', 'manusia', 'operator', 'titip',
  'lusa', 'nanti', 'sekarang', 'iya', 'ya', 'baik', 'oke', 'makasih',
]);

const EN_WORDS = new Set([
  'i', 'want', 'would', 'like', 'book', 'booking', 'appointment', 'please',
  'what', 'when', 'where', 'how', 'much', 'the', 'is', 'are', 'you', 'open',
  'close', 'price', 'cost', 'tomorrow', 'today', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'morning',
  'afternoon', 'evening', 'name', 'my', 'for', 'with', 'human', 'person',
  'speak', 'talk', 'message', 'leave', 'thanks', 'thank', 'hello', 'hi',
  'yes', 'yeah', 'cancel', 'change', 'reschedule', 'teeth', 'tooth',
  'dentist', 'cleaning', 'checkup', 'child', 'kid',
]);

/**
 * Detect 'en' | 'id' from an utterance. `hint` is a BCP-47 tag such as the
 * `lang` field Twilio puts on prompt messages ("en-US", "id-ID").
 * Returns null when there is not enough signal.
 */
function detectLanguage(text, hint) {
  if (hint) {
    const h = String(hint).toLowerCase();
    if (h.startsWith('id') || h.startsWith('in')) return 'id';
    if (h.startsWith('en')) return 'en';
  }
  if (!text) return null;
  const words = text.toLowerCase().replace(/[^a-zà-ÿ'\s]/g, ' ').split(/\s+/).filter(Boolean);
  let idScore = 0;
  let enScore = 0;
  for (const w of words) {
    if (ID_WORDS.has(w)) idScore += 1;
    if (EN_WORDS.has(w)) enScore += 1;
  }
  if (idScore === 0 && enScore === 0) return null;
  if (idScore > enScore) return 'id';
  if (enScore > idScore) return 'en';
  return null;
}

/** Explicit language-switch requests. Returns 'en' | 'id' | null. */
function explicitLanguageRequest(text) {
  const t = ' ' + text.toLowerCase() + ' ';
  if (/(speak|talk|use|in) english/.test(t) || /bahasa inggris/.test(t)) return 'en';
  if (/bahasa indonesia/.test(t) || /(speak|talk|use) indonesian/.test(t) ||
      /pakai bahasa/.test(t) || /ngomong indonesia/.test(t)) return 'id';
  return null;
}

const YES_WORDS = [
  'yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'sure', 'ok', 'okay',
  'confirm', 'confirmed', 'sounds good', 'that\'s right',
  'iya', 'ya', 'betul', 'benar', 'oke', 'ok', 'setuju', 'boleh', 'jadi',
  'cocok', 'pas', 'lanjut',
];
const NO_WORDS = [
  'no', 'nope', 'wrong', 'not correct', 'cancel that', 'never mind', 'nevermind',
  'tidak', 'nggak', 'enggak', 'bukan', 'salah', 'batal', 'nggak jadi', 'tidak jadi',
];

function isYes(text) {
  const t = text.toLowerCase().trim();
  return YES_WORDS.some((w) => t === w || t.startsWith(w + ' ') || t.includes(' ' + w + ' '));
}
function isNo(text) {
  const t = text.toLowerCase().trim();
  return NO_WORDS.some((w) => t === w || t.startsWith(w + ' ') || t.includes(' ' + w));
}

const STRINGS = {
  en: {
    greeting: (clinic, agent) =>
      `Hello, thank you for calling ${clinic}. This is ${agent}, the virtual front desk. I can answer questions, book an appointment, or take a message. How can I help you today?`,
    menuHint:
      'You can ask me about our opening hours, prices, or services — or say "book an appointment" to make one.',
    switched: 'Of course, we can continue in English. How can I help you?',
    askName: 'Great, I can help you book that. May I have your name, please?',
    askService: (name) =>
      `Thanks${name ? ', ' + name : ''}. Which treatment would you like? We offer checkups, cleaning and scaling, fillings, whitening, braces consultations, root canal treatment, kids dentistry, and extractions.`,
    askDay: (service) =>
      `For ${service}, which day works best for you? You can say today, tomorrow, or a day like Saturday.`,
    askTime: (dayLabel) =>
      `And what time on ${dayLabel}? We are open from 9 AM. For example, you can say 10 AM or 2:30 PM.`,
    askTimeAgain:
      'Sorry, I did not catch a clear time. What time would you like? For example, 10 AM or 2:30 PM.',
    askDayAgain:
      'Sorry, which day would you like? You can say today, tomorrow, or a weekday name like Saturday.',
    askServiceAgain:
      'Which treatment would you like? For example, a checkup, cleaning and scaling, a filling, or whitening.',
    askNameAgain: 'May I have your name for the booking, please?',
    closedSunday:
      'We are closed on Sundays, so I cannot book that day. Would Saturday or Monday work instead?',
    outsideHours: (timeLabel) =>
      `We are not open at ${timeLabel} on that day. Our hours that day are a bit shorter — could you pick a time inside opening hours?`,
    confirmBooking: (b) =>
      `Let me confirm: ${b.serviceName} for ${b.name}, on ${b.dayLabel} at ${b.timeLabel}. Is that correct?`,
    bookingDone: (b) =>
      `All set! Your appointment is booked: ${b.serviceName} for ${b.name}, on ${b.dayLabel} at ${b.timeLabel}. Please arrive about 10 minutes early, and bring your ID card. Is there anything else I can help with?`,
    bookingCancelled:
      'No problem, I have cancelled that booking request. Would you like to pick a different time, or is there something else I can help with?',
    askMessage:
      'Of course. Please tell me the message you would like to leave, and I will pass it to our team word for word.',
    askMessageName: 'Thank you. And who is the message from?',
    messageDone: (name) =>
      `Thank you${name ? ', ' + name : ''}. Your message has been saved and our team will see it. Is there anything else I can help with?`,
    handoff:
      'Of course. In a live setup I would now transfer you to a member of our front-desk team. This is a demo line, so instead I have flagged your call for a human callback, and our team will get back to you shortly. Thank you for your patience.',
    goodbye:
      'Thank you for calling. We look forward to seeing you. Have a great day!',
    fallbackUnknown:
      'I can help with opening hours, location, prices and services, booking an appointment, or taking a message. What would you like to do?',
    priceAnswer: (service) =>
      `${service.nameEn} is ${service.priceTextEn}, and takes about ${service.durationMin} minutes. Would you like to book it?`,
    serviceBookPrompt: (service) =>
      `${service.nameEn} takes about ${service.durationMin} minutes and is ${service.priceTextEn}. Would you like to book it?`,
    dtmfNote:
      'I noticed a keypad press. You can just speak to me — tell me what you need, like booking an appointment.',
    stillThere:
      'Is there anything else I can help you with?',
    cancelDone:
      'Done, I have cancelled that appointment. Is there anything else I can help with?',
    cancelNone:
      'I do not see an appointment booked on this call to cancel. Would you like to make a new booking instead?',
    youreWelcome:
      'You are very welcome. Is there anything else I can help you with?',
  },
  id: {
    greeting: (clinic, agent) =>
      `Halo, terima kasih sudah menelepon ${clinic}. Saya ${agent}, resepsionis virtual. Saya bisa menjawab pertanyaan, membuatkan janji temu, atau menerima pesan. Ada yang bisa saya bantu hari ini?`,
    menuHint:
      'Silakan tanya jam buka, harga, atau layanan kami — atau bilang "mau booking" untuk membuat janji.',
    switched: 'Baik, kita lanjut dalam Bahasa Indonesia. Ada yang bisa saya bantu?',
    askName: 'Baik, saya bantu buatkan janji. Boleh tahu nama Anda?',
    askService: (name) =>
      `Terima kasih${name ? ', ' + name : ''}. Perawatan apa yang Anda inginkan? Kami ada pemeriksaan, pembersihan karang gigi, tambal gigi, pemutihan gigi, konsultasi behel, perawatan saluran akar, dokter gigi anak, dan cabut gigi.`,
    askDay: (service) =>
      `Untuk ${service}, hari apa yang paling cocok untuk Anda? Bisa bilang hari ini, besok, atau nama hari seperti Sabtu.`,
    askTime: (dayLabel) =>
      `Jam berapa di hari ${dayLabel}? Kami buka dari jam 9 pagi. Contohnya, jam 10 pagi atau jam setengah 3 sore.`,
    askTimeAgain:
      'Maaf, jamnya belum jelas. Jam berapa yang Anda inginkan? Contohnya jam 10 pagi atau jam setengah 3 sore.',
    askDayAgain:
      'Maaf, hari apa yang Anda inginkan? Bisa bilang hari ini, besok, atau nama hari seperti Sabtu.',
    askServiceAgain:
      'Perawatan apa yang Anda inginkan? Contohnya pemeriksaan, pembersihan karang gigi, tambal gigi, atau pemutihan gigi.',
    askNameAgain: 'Boleh tahu nama Anda untuk booking-nya?',
    closedSunday:
      'Hari Minggu kami tutup, jadi tidak bisa booking di hari itu. Hari Sabtu atau Senin bagaimana?',
    outsideHours: (timeLabel) =>
      `Kami tidak buka jam ${timeLabel} di hari itu. Jam buka kami hari itu lebih pendek — bisa pilih jam di dalam jam operasional?`,
    confirmBooking: (b) =>
      `Saya konfirmasi ya: ${b.serviceName} untuk ${b.name}, hari ${b.dayLabel} jam ${b.timeLabel}. Apakah sudah benar?`,
    bookingDone: (b) =>
      `Sudah tercatat! Janji Anda: ${b.serviceName} untuk ${b.name}, hari ${b.dayLabel} jam ${b.timeLabel}. Mohon datang sekitar 10 menit lebih awal dan bawa KTP ya. Ada lagi yang bisa saya bantu?`,
    bookingCancelled:
      'Baik, permintaan booking itu saya batalkan. Mau pilih waktu lain, atau ada hal lain yang bisa saya bantu?',
    askMessage:
      'Boleh. Silakan sampaikan pesan yang ingin Anda titipkan, nanti saya teruskan ke tim kami persis seperti yang Anda katakan.',
    askMessageName: 'Terima kasih. Pesan ini dari siapa ya?',
    messageDone: (name) =>
      `Terima kasih${name ? ', ' + name : ''}. Pesan Anda sudah tersimpan dan akan dilihat tim kami. Ada lagi yang bisa saya bantu?`,
    handoff:
      'Baik. Di sistem yang live, Anda sekarang akan saya sambungkan ke tim resepsionis kami. Ini nomor demo, jadi sebagai gantinya panggilan Anda saya tandai untuk dihubungi kembali oleh staf kami. Terima kasih atas kesabarannya.',
    goodbye:
      'Terima kasih sudah menelepon. Kami tunggu kedatangannya. Semoga hari Anda menyenangkan!',
    fallbackUnknown:
      'Saya bisa membantu soal jam buka, lokasi, harga dan layanan, membuat janji temu, atau menerima pesan. Anda mau yang mana?',
    priceAnswer: (service) =>
      `${service.nameId} harganya ${service.priceTextId}, dan waktunya sekitar ${service.durationMin} menit. Mau sekalian saya booking-kan?`,
    serviceBookPrompt: (service) =>
      `${service.nameId} waktunya sekitar ${service.durationMin} menit dan harganya ${service.priceTextId}. Mau saya booking-kan?`,
    dtmfNote:
      'Saya mendeteksi tombol keypad. Silakan bicara saja — sampaikan kebutuhan Anda, misalnya mau membuat janji.',
    stillThere: 'Ada lagi yang bisa saya bantu?',
    cancelDone:
      'Baik, janji tersebut sudah saya batalkan. Ada lagi yang bisa saya bantu?',
    cancelNone:
      'Di panggilan ini belum ada janji yang terbooking untuk dibatalkan. Mau saya buatkan booking baru?',
    youreWelcome:
      'Sama-sama. Ada lagi yang bisa saya bantu?',
  },
};

function strings(lang) {
  return STRINGS[lang] || STRINGS.en;
}

module.exports = { detectLanguage, explicitLanguageRequest, isYes, isNo, strings };
