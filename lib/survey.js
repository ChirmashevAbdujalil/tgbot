import { tg } from './telegram.js';
import { db } from './db.js';

// iqtidorasti.uz so‘rovnomasi uchun Telegram akkauntni tasdiqlash.
// Saytdagi tugma foydalanuvchini botga "/start sv_XXXX" bilan yuboradi — bot kodni saytga jo‘natadi
// va sayt qaytargan javobni foydalanuvchiga ko‘rsatadi.

const SURVEY_URL = 'https://iqtidorasti.uz/telegram/survey-link/';
const TIMEOUT_MS = 10_000;
const BUTTON_TEXT = '📝 So‘rovnomaga qaytish';
const FAIL_TEXT = 'Hozir tasdiqlab bo‘lmadi. Birozdan keyin so‘rovnoma sahifasidagi tugmani qayta bosing.';

export const isSurveyCode = (arg) => typeof arg === 'string' && arg.startsWith('sv_');

// Saytga so‘rov: faqat https, redirectga ergashilmaydi (301/302 — xato), 10 soniya kutiladi
async function linkOnSite(code, from) {
  const secret = process.env.SURVEY_BOT_SECRET;
  if (!secret) throw new Error('SURVEY_BOT_SECRET o‘rnatilmagan');
  const res = await fetch(SURVEY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Bot-Secret': secret },
    body: JSON.stringify({
      code,
      telegram_id: from.id,
      username: from.username || '',
      first_name: from.first_name || '',
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`JSON emas: ${raw.slice(0, 200)}`);
  }
  if (!data || typeof data !== 'object' || typeof data.text !== 'string' || !data.text.trim()) {
    throw new Error(`Kutilmagan javob: ${raw.slice(0, 200)}`);
  }
  return data;
}

// Saytda tasdiqlangan foydalanuvchilar: uid → { n, u, url, t }. Kanaldan chiqsa — bot eslatma yuboradi
export const LINKED = 'survey:linked';
export const getLinked = (uid) => db().hget(LINKED, String(uid));

// «📝 So‘rovnomaga qaytish»: https — Mini App (Telegram ichida ochiladi), boshqasi — oddiy havola
export function surveyButton(url) {
  const u = typeof url === 'string' ? url.trim() : '';
  if (!u) return null;
  return u.startsWith('https://') ? { text: BUTTON_TEXT, web_app: { url: u } } : { text: BUTTON_TEXT, url: u };
}

function backButton(url) {
  const btn = surveyButton(url);
  return btn ? { inline_keyboard: [[btn]] } : undefined;
}

const plain = (chatId, text, reply_markup) =>
  tg('sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4096),
    link_preview_options: { is_disabled: true },
    ...(reply_markup ? { reply_markup } : {}),
  });

export async function surveyStart(m, code) {
  const chatId = m.chat.id;
  let data;
  try {
    data = await linkOnSite(code, m.from);
  } catch (e) {
    console.error('survey-link:', e.name === 'TimeoutError' ? 'timeout (10s)' : e.message);
    return plain(chatId, FAIL_TEXT);
  }
  if (data.ok === true) {
    const f = m.from;
    await db()
      .hset(LINKED, {
        [f.id]: {
          n: [f.first_name, f.last_name].filter(Boolean).join(' ') || null,
          u: f.username || null,
          url: typeof data.url === 'string' ? data.url.trim() : '',
          t: Date.now(),
        },
      })
      .catch((e) => console.error('survey-link saqlash:', e.message));
  }
  const markup = backButton(data.url);
  try {
    return await plain(chatId, data.text, markup);
  } catch (e) {
    // Tugma noto‘g‘ri bo‘lsa (Telegram qabul qilmasa) — matnni tugmasiz bo‘lsa ham yetkazamiz
    if (!markup) throw e;
    console.error('survey-link tugma:', e.message);
    return plain(chatId, data.text);
  }
}
