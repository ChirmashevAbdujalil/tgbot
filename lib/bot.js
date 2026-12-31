import { tg, tgUpload } from './telegram.js';
import { db } from './db.js';
import { cfg, isAdmin } from './config.js';
import { parseDeadline, fmtDate, fmtLeft, timeNow } from './time.js';
import { ADMIN_COMMANDS } from './commands.js';
import { isSurveyCode, surveyStart, getLinked, surveyButton } from './survey.js';
import { analyzePoll, FLAGS, AUDIT, riskMark, findSpikes, compareGroup, hourly } from './audit.js';

const MAX_OPTIONS = 30;
// Variantlar shundan ko‘p bo‘lsa, statistika ixcham ko‘rinishda (Telegram xabari 4096 belgidan oshmasligi uchun)
const COMPACT_FROM = 10;
const MAX_OPTION_LEN = 60;
const STATE_TTL = 60 * 60; // so‘rovnoma yaratish jarayoni 1 soat saqlanadi

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const stateKey = (uid) => `state:${uid}`;
const pollKey = (id) => `poll:${id}`;
const countsKey = (id) => `poll:${id}:counts`;
const votersKey = (id) => `poll:${id}:voters`;
// Asosiy kanaldan chiqib ketgani uchun ayirilgan ovozlar (variant bo‘yicha)
const leftKey = (id) => `poll:${id}:left`;
// Ovoz berganlar haqida ma’lumot (ism, username, vaqt) — faqat adminlar ko‘radi
const infoKey = (id) => `poll:${id}:info`;
// Kanaldan chiqib ketgani uchun ayirilgan ovozlar jurnali
const leftLogKey = (id) => `poll:${id}:leftlog`;
// Kanaldan chiqib ketgani uchun ayirilgan, qayta a’zo bo‘lsa tiklanadigan ovozlar: uid → variant
const pendingKey = (id) => `poll:${id}:pending`;

const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ') || `ID ${u.id}`;

// ───────────────────────── yordamchi funksiyalar ─────────────────────────

const isParseError = (e) => /can't parse entities|unsupported start tag|can't find end/i.test(e.message);
const stripHtml = (t) =>
  String(t)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

async function send(chatId, text, extra = {}) {
  const params = { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra };
  try {
    return await tg('sendMessage', params);
  } catch (e) {
    // Himoya: HTML xatosi bo‘lsa ham foydalanuvchi javobsiz qolmasin — oddiy matn sifatida yuboramiz
    if (!isParseError(e)) throw e;
    console.error('HTML xatosi, oddiy matn yuborildi:', e.message);
    return tg('sendMessage', { ...params, text: stripHtml(text), parse_mode: undefined });
  }
}

function answer(q, text, alert = false) {
  return tg('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: alert }).catch(() => {});
}

// Tugma bosilganda xabarni tahrirlaydi, aks holda yangi xabar yuboradi
async function respond(ctx, text, markup) {
  if (ctx.cbq?.message) {
    await answer(ctx.cbq);
    try {
      return await tg('editMessageText', {
        chat_id: ctx.cbq.message.chat.id,
        message_id: ctx.cbq.message.message_id,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: markup,
      });
    } catch (e) {
      if (/not modified/.test(e.message)) return;
      if (isParseError(e)) console.error('HTML xatosi (tahrir):', e.message);
    }
  }
  return send(ctx.user.id, text, markup ? { reply_markup: markup } : {});
}

let me;
async function botUsername() {
  if (!me) me = await tg('getMe');
  return me.username;
}

function postLink(poll) {
  if (!poll.messageId) return null;
  if (poll.chatUsername) return `https://t.me/${poll.chatUsername}/${poll.messageId}`;
  return `https://t.me/c/${String(poll.chatId).replace(/^-100/, '')}/${poll.messageId}`;
}

function backMarkup(poll) {
  const link = postLink(poll);
  return link ? { inline_keyboard: [[{ text: '↩️ Postga qaytish', url: link }]] } : undefined;
}

// Qog‘oz (oflayn) ovozlar — mas’ullar yig‘ib, admin /qogoz bilan kiritadi; alohida saqlanadi
const paperKey = (id) => `poll:${id}:paper`;
const paperLogKey = (id) => `poll:${id}:paperlog`;
async function getPaper(id) {
  return (await db().hgetall(paperKey(id))) || {};
}
// Onlayn ovozlar (bot orqali)
async function getOnline(id) {
  return (await db().hgetall(countsKey(id))) || {};
}
// Jami: onlayn + qog‘oz — post, TOP-3, reja va statistika shu bo‘yicha
async function getCounts(id) {
  const [online, paper] = await Promise.all([getOnline(id), getPaper(id)]);
  const out = { ...online };
  for (const [i, v] of Object.entries(paper)) out[i] = Number(out[i] || 0) + Number(v || 0);
  return out;
}

// ───────────────────────── reyting (TOP-3) ─────────────────────────

const MEDALS = ['🥇', '🥈', '🥉'];
// Tugma ranglari (Bot API 9.4+): success — yashil, primary — ko‘k. Eski ilovalarda oddiy ko‘rinadi
const STYLES = ['success', 'primary', 'primary'];

// Har bir variantning o‘rni. Teng ovozlilar bir xil o‘rinni oladi (10, 10, 8 → 1, 1, 3).
// Ovozi yo‘q variantlar reytingga kirmaydi (0)
function ranks(counts, n) {
  const vals = Array.from({ length: n }, (_, i) => Number(counts[i] || 0));
  return vals.map((v) => (v > 0 ? 1 + vals.filter((x) => x > v).length : 0));
}

const medalOf = (rank) => (rank >= 1 && rank <= cfg().highlightTop ? MEDALS[rank - 1] : '');

// ───────────────────────── reja bo‘yicha ranglar ─────────────────────────

const hasPlan = (poll) => Array.isArray(poll.targets) && poll.targets.some((t) => Number(t) > 0);

// Bajarilish foiziga qarab rang: yashil — reja bajarildi, ko‘k — yarmidan oshdi, qizil — orqada
function planStyle(n, goal) {
  if (!goal) return null;
  const p = (n * 100) / goal;
  if (p >= cfg().planGreen) return 'success';
  if (p >= cfg().planBlue) return 'primary';
  return 'danger';
}
const PLAN_MARK = { success: '🟢', primary: '🔵', danger: '🔴' };
// Diqqat: HTML xabarlarda "<" belgisi &lt; ko‘rinishida yozilishi shart, aks holda Telegram xabarni rad etadi
const planLegend = () =>
  `🟢 ≥${cfg().planGreen}% · 🔵 ${cfg().planBlue}–${cfg().planGreen - 1}% · 🔴 &lt;${cfg().planBlue}%`;

// Kanal postidagi tugmalar: har bir variant botga yo‘naltiradi (deep link)
async function pollKeyboard(poll, counts) {
  counts = counts || (await getCounts(poll.id));
  const username = await botUsername();
  const show = cfg().showCounts || poll.closed;
  // Ovozlar yashirilgan bo‘lsa, reyting ham ko‘rsatilmaydi
  const r = show ? ranks(counts, poll.options.length) : [];
  // Tartib: avval 🥇🥈🥉 o‘rinlar (o‘rni bo‘yicha), keyin qolganlar asl tartibda.
  // Tugma havolasidagi variant raqami o‘zgarmaydi, shuning uchun tartib o‘zgarsa ham ovoz to‘g‘ri variantga tushadi
  const top = (i) => (medalOf(r[i]) ? r[i] : Infinity);
  const order = poll.options.map((_, i) => i).sort((a, b) => top(a) - top(b) || a - b);
  const rows = order.map((i) => {
    const opt = poll.options[i];
    const medal = medalOf(r[i]);
    let text = show ? `${opt} — ${Number(counts[i] || 0)}` : opt;
    if (medal) text = `${medal} ${text}`;
    const btn = poll.closed
      ? { text, callback_data: 'closed' }
      : { text, url: `https://t.me/${username}?start=v${poll.id}_${i}` };
    // Reja kiritilgan bo‘lsa — rang reja bajarilishiga qarab, aks holda TOP-3 bo‘yicha
    const style = !show
      ? null
      : hasPlan(poll)
        ? planStyle(Number(counts[i] || 0), Number(poll.targets[i] || 0))
        : medal
          ? STYLES[r[i] - 1]
          : null;
    if (style) btn.style = style;
    return [btn];
  });
  if (poll.closed) rows.push([{ text: closedLabel(poll), callback_data: 'closed' }]);
  else if (poll.deadline) rows.push([{ text: `⏳ ${fmtDate(poll.deadline)} gacha`, callback_data: `dl:${poll.id}` }]);
  return { inline_keyboard: rows };
}

const closedLabel = (poll) =>
  poll.closedReason === 'deadline' ? '⏰ Ovoz berish muddati tugagan' : '🔒 Ovoz berish yakunlangan';

// ───────────────────────── muddat ─────────────────────────

const isExpired = (poll) => !poll.closed && poll.deadline && Date.now() >= poll.deadline;

// Muddati tugagan so‘rovnomani yopish va yaratgan adminga natijani yuborish
async function closeByDeadline(poll) {
  poll.closed = true;
  poll.closedReason = 'deadline';
  // Bir nechta so‘rov bir vaqtda kelsa ham yopish va xabar bir marta bo‘ladi
  if (!(await db().set(`closing:${poll.id}`, 1, { nx: true, ex: 3600 }))) return;
  const fresh = await db().get(pollKey(poll.id));
  if (fresh) {
    Object.assign(fresh, { closed: true, closedReason: 'deadline' });
    await db().set(pollKey(poll.id), fresh);
  }
  await refreshPost(poll);
  const view = await resultsView(poll.id);
  if (view && poll.createdBy) {
    await send(poll.createdBy, `⏰ <b>So‘rovnoma #${poll.id} muddati tugadi.</b> Yakuniy natijalar:\n\n${view.text}`, {
      reply_markup: view.markup,
    }).catch(() => {});
  }
}

// Muddati o‘tgan faol so‘rovnomalarni yopish. Har bir yangilikda chaqiriladi (ko‘pi bilan minutiga 1 marta)
// Post ko‘rinishi o‘zgarganda (yangi versiya) kanaldagi barcha postlar bir marta qayta chiziladi
const LAYOUT = 2;

export async function sweepExpired(force = false) {
  if (!force && !(await db().set('sweep:lock', 1, { nx: true, ex: 60 }))) return 0;
  let closed = 0;
  const ids = await db().lrange('polls', 0, 49);
  if (Number(await db().get('layout:v')) !== LAYOUT) {
    let ok = true;
    for (const id of ids) {
      const poll = await db().get(pollKey(id));
      if (poll && !(await refreshPost(poll))) ok = false;
    }
    if (ok) await db().set('layout:v', LAYOUT);
  }
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (poll && isExpired(poll)) {
      await closeByDeadline(poll);
      closed++;
    } else if (poll && (await db().get(`dirty:${id}`))) {
      // Avval Telegram cheklovi tufayli yangilanmay qolgan postni to‘g‘rilash
      if (await refreshPost(poll)) await db().del(`dirty:${id}`);
    }
  }
  return closed;
}

// Ovozdan keyin kanal postidagi sonlarni yangilash
async function refreshPost(poll) {
  if (!poll.messageId) return true;
  try {
    await tg('editMessageReplyMarkup', {
      chat_id: poll.chatId,
      message_id: poll.messageId,
      reply_markup: await pollKeyboard(poll),
    });
    return true;
  } catch (e) {
    if (/not modified/.test(e.message)) return true;
    // Ovozlar juda tez kelsa Telegram tahrirlashni vaqtincha cheklaydi (429).
    // Ovoz bazada saqlangan; post keyingi ovozda yoki 1 daqiqa ichida avtomatik yangilanadi
    console.error('refreshPost:', e.message);
    await db().set(`dirty:${poll.id}`, 1, { ex: 3600 });
    return false;
  }
}

// ───────────────────────── a’zolikni tekshirish ─────────────────────────

function isMember(m) {
  return ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
}

// Berilgan kanallardan foydalanuvchi a’zo bo‘lmaganlari
async function missingChannels(userId, channels) {
  const missing = [];
  for (const ch of channels) {
    const m = await tg('getChatMember', { chat_id: ch, user_id: userId });
    if (!isMember(m)) missing.push(ch);
  }
  return missing;
}

// ───────────────────────── kanallar sozlamasi (bot orqali) ─────────────────────────

// Majburiy kanallar faqat so‘rovnoma yaratishda (/new) kiritiladi. Botdan foydalanish (/start) uchun —
// hozir faol so‘rovnomalarning kanallari; faol so‘rovnoma bo‘lmasa, a’zolik talab qilinmaydi
async function activeChannels() {
  const out = [];
  for (const pid of await db().lrange('polls', 0, 49)) {
    const p = await db().get(pollKey(pid));
    if (!p || p.closed || isExpired(p)) continue;
    for (const c of await pollChannels(p)) if (!out.some((x) => sameCh(x, c))) out.push(c);
  }
  return out;
}

// «📋 Avvalgidek» — oxirgi so‘rovnomada kiritilgan kanallar
async function lastPollChannels() {
  for (const pid of await db().lrange('polls', 0, 9)) {
    const p = await db().get(pollKey(pid));
    if (p?.channels?.length) return p.channels;
  }
  return [];
}

// So‘rovnomaning majburiy kanallari (post kanali birinchi). Eski so‘rovnomalar — Vercel’dagi kanallar
async function pollChannels(poll) {
  // Bo‘sh ro‘yxat ([]) — a’zolik talab qilinmaydi; maydon umuman yo‘q (eski so‘rovnoma) — Vercel’dagi kanallar
  return Array.isArray(poll?.channels) ? poll.channels : cfg().voteChannels;
}
const pollPostChannel = (poll) =>
  poll.postChannel || (poll.chatUsername ? `@${poll.chatUsername}` : poll.chatId ? String(poll.chatId) : cfg().postChannel);

const sameCh = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const botId = () => Number(String(cfg().token || '').split(':')[0]);

// '@kanal', 'https://t.me/kanal', '-100123…' → kanal identifikatori
function parseChannelRef(raw) {
  const t = String(raw || '').trim();
  if (!t) return null;
  if (/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)/i.test(t)) return { err: 'private', raw: t };
  let m = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z]\w{3,})(?:\/\d+)?\/?$/i.exec(t);
  if (m) return { ref: `@${m[1]}` };
  m = /^@([A-Za-z]\w{3,})$/.exec(t);
  if (m) return { ref: `@${m[1]}` };
  if (/^-100\d{5,}$/.test(t)) return { ref: t };
  return { err: 'format', raw: t };
}

// Xabardan kanallarni olish: forward qilingan post yoki matn (har qatorda / bo‘sh joy bilan)
function channelRefs(m) {
  const fwd = m.forward_origin?.chat || m.forward_from_chat;
  if (fwd) return [{ ref: fwd.username ? `@${fwd.username}` : String(fwd.id) }];
  return (m.text || '')
    .split(/[\s,]+/)
    .map(parseChannelRef)
    .filter(Boolean);
}

const REF_ERR = {
  private: (r) =>
    `${esc(r)} — yopiq kanal havolasini bot taniy olmaydi. O‘sha kanaldan biror postni shu yerga <b>forward</b> qiling.`,
  format: (r) => `«${esc(r)}» — kanal emas. Namuna: <code>@kanal</code> yoki <code>https://t.me/kanal</code>`,
};

// Kanalni tekshirish: mavjudmi, bot adminmi (a’zolikni tekshirish va chiqib ketishni ko‘rish uchun shart)
async function resolveChannel(ref, { post = false } = {}) {
  let chat;
  try {
    chat = await tg('getChat', { chat_id: ref });
  } catch {
    return { err: `${esc(ref)} — topilmadi. Username to‘g‘rimi va bot kanalga admin qilinganmi?` };
  }
  const name = esc(chat.username ? `@${chat.username}` : chat.title || ref);
  if (!['channel', 'supergroup', 'group'].includes(chat.type)) return { err: `${name} — bu kanal yoki guruh emas.` };
  let me = null;
  try {
    me = await tg('getChatMember', { chat_id: chat.id, user_id: botId() });
  } catch {}
  if (!me || !['administrator', 'creator'].includes(me.status))
    return { err: `${name} — bot bu kanalda <b>admin emas</b>. Avval botni kanalga admin qiling.` };
  if (post && chat.type === 'channel' && me.can_post_messages === false)
    return { err: `${name} — botda <b>post joylash</b> huquqi yo‘q.` };
  const ch = chat.username ? `@${chat.username}` : String(chat.id);
  await db().del(`chinfo:${ch}`); // nomi va havolasi yangidan olinsin
  await channelInfo(ch);
  return { ch };
}

async function chLabel(ch) {
  const info = await channelInfo(ch);
  return ch.startsWith('@') && info.title && !sameCh(info.title, ch) ? `${info.title} (${ch})` : info.title || ch;
}

async function channelInfo(ch) {
  const key = `chinfo:${ch}`;
  const cached = await db().get(key);
  if (cached) return cached;
  let info = { title: ch, link: ch.startsWith('@') ? `https://t.me/${ch.slice(1)}` : null };
  try {
    const chat = await tg('getChat', { chat_id: ch });
    info.title = chat.title || ch;
    if (chat.username) info.link = `https://t.me/${chat.username}`;
    else if (chat.invite_link) info.link = chat.invite_link;
    else info.link = await tg('exportChatInviteLink', { chat_id: ch });
  } catch (e) {
    console.error('channelInfo:', e.message);
  }
  await db().set(key, info, { ex: 6 * 60 * 60 });
  return info;
}

// callbackData: 'gate' (umumiy kirish) yoki 'chk:<pollId>:<idx>' (ovoz berish)
async function subscribeMarkup(channels, callbackData, label = (t) => `➕ ${t}`) {
  const rows = [];
  for (const ch of channels) {
    const info = await channelInfo(ch);
    if (info.link) rows.push([{ text: label(info.title), url: info.link }]);
  }
  rows.push([{ text: '✅ A’zo bo‘ldim — tekshirish', callback_data: callbackData }]);
  return { inline_keyboard: rows };
}

// ───────────────────────── umumiy kirish (majburiy a’zolik) ─────────────────────────

const GATE_TEXT = (n) =>
  `🔐 Botdan foydalanish uchun avval quyidagi kanal${n > 1 ? 'lar' : ''}ga a’zo bo‘ling.\n\n` +
  'A’zo bo‘lgach, «✅ A’zo bo‘ldim — tekshirish» tugmasini bosing.';

async function welcome(ctx) {
  const first = (await activeChannels())[0];
  const info = first ? await channelInfo(first) : null;
  const markup = info?.link ? { inline_keyboard: [[{ text: `📢 ${info.title}`, url: info.link }]] } : undefined;
  return respond(ctx, USER_HELLO, markup);
}

// Oddiy foydalanuvchi botga yozganda: umumiy kanal(lar)ga a’zo bo‘lmasa — bot ishlamaydi
async function gate(ctx) {
  let missing;
  try {
    missing = await missingChannels(ctx.user.id, await activeChannels());
  } catch (e) {
    console.error('getChatMember:', e.message, '— bot kanalda admin ekanini tekshiring');
    return respond(ctx, '⚠️ A’zolikni tekshirib bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.');
  }
  if (!missing.length) return welcome(ctx);
  if (ctx.cbq) return answer(ctx.cbq, '❌ Siz hali barcha kanallarga a’zo bo‘lmagansiz!', true);
  return send(ctx.user.id, GATE_TEXT(missing.length), { reply_markup: await subscribeMarkup(missing, 'gate') });
}

// ───────────────────────── ovoz berish ─────────────────────────

// Ovozdan keyingi eslatma: kanaldan chiqilsa ovoz ayiriladi
async function leaveWarning(channels) {
  const names = [];
  for (const ch of channels || (await activeChannels())) {
    names.push(ch.startsWith('@') ? ch : (await channelInfo(ch)).title);
  }
  if (!names.length) return '';
  const list = names.map((n) => `<b>${esc(n)}</b>`).join(', ');
  return (
    '\n\n⚠️ <b>Eslatma:</b> ' +
    (names.length > 1
      ? `agar ${list} kanallaridan birortasidan chiqib ketsangiz, bergan ovozingiz avtomatik ravishda ayiriladi.`
      : `agar ${list} kanalidan chiqib ketsangiz, bergan ovozingiz avtomatik ravishda ayiriladi.`)
  );
}

async function tryVote(ctx, pollId, idx) {
  const { user } = ctx;
  const poll = await db().get(pollKey(pollId));
  if (!poll || !Number.isInteger(idx) || idx < 0 || idx >= poll.options.length) {
    return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  }
  if (isExpired(poll)) await closeByDeadline(poll);
  if (poll.closed) {
    const why =
      poll.closedReason === 'deadline'
        ? `⏰ Bu so‘rovnomada ovoz berish muddati tugagan (${fmtDate(poll.deadline)}).`
        : '🔒 Bu so‘rovnomada ovoz berish yakunlangan.';
    return respond(ctx, why, backMarkup(poll));
  }

  const prev = await db().hget(votersKey(pollId), String(user.id));
  if (prev !== null && prev !== undefined) {
    return respond(
      ctx,
      `ℹ️ Siz bu so‘rovnomada allaqachon ovoz bergansiz.\n\nSizning tanlovingiz: <b>${esc(poll.options[Number(prev)])}</b>` +
        (await leaveWarning(await pollChannels(poll))),
      backMarkup(poll),
    );
  }

  let missing;
  try {
    // Ovoz berish uchun: shu so‘rovnomaga biriktirilgan kanallar (post kanali birinchi)
    missing = await missingChannels(user.id, await pollChannels(poll));
  } catch (e) {
    console.error('getChatMember:', e.message, '— bot kanalda admin ekanini tekshiring');
    return respond(ctx, '⚠️ A’zolikni tekshirib bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.');
  }

  if (missing.length) {
    if (ctx.cbq) return answer(ctx.cbq, '❌ Siz hali kanalga a’zo bo‘lmagansiz! Avval a’zo bo‘ling.', true);
    return send(
      user.id,
      `📢 Ovoz berish uchun avval quyidagi kanal${missing.length > 1 ? 'lar' : ''}ga a’zo bo‘ling.\n\n` +
        `Siz tanlagan variant: <b>${esc(poll.options[idx])}</b>\n\n` +
        'A’zo bo‘lgach, «✅ A’zo bo‘ldim — tekshirish» tugmasini bosing.',
      { reply_markup: await subscribeMarkup(missing, `chk:${pollId}:${idx}`) },
    );
  }

  // hsetnx — bir foydalanuvchi faqat bir marta ovoz bera oladi (bir vaqtda bosilsa ham)
  const added = await db().hsetnx(votersKey(pollId), String(user.id), idx);
  if (!added) {
    const p = await db().hget(votersKey(pollId), String(user.id));
    return respond(
      ctx,
      `ℹ️ Siz bu so‘rovnomada allaqachon ovoz bergansiz.\n\nSizning tanlovingiz: <b>${esc(poll.options[Number(p)])}</b>`,
      backMarkup(poll),
    );
  }
  await db().hincrby(countsKey(pollId), String(idx), 1);
  // O‘zi qayta ovoz berdi — avvalgi ayirilgan ovozni avtomatik tiklash kerak emas
  await db().hdel(pendingKey(pollId), String(user.id));
  await db().hset(infoKey(pollId), {
    [String(user.id)]: {
      n: fullName(user),
      u: user.username || null,
      t: Date.now(),
      lc: user.language_code || null, // Telegram ilovasi tili — audit uchun
      pr: user.is_premium ? 1 : 0,
    },
  });
  await refreshPost(poll);
  await respond(
    ctx,
    `✅ Ovozingiz qabul qilindi!\n\nSiz tanlagan variant: <b>${esc(poll.options[idx])}</b>` +
      (await leaveWarning(await pollChannels(poll))),
    backMarkup(poll),
  );
  // Ovozdan keyin alohida xabar: tavsiya etilgan kanal
  return sendRecommendation(user.id).catch((e) => console.error('tavsiya:', e.message));
}

// Tavsiya kanali: RECOMMEND_CHANNEL (Vercel) bilan o‘zgartiriladi, «off» — o‘chiriladi
const recommendChannel = () => {
  const v = (process.env.RECOMMEND_CHANNEL || '@abdujalil_chirmashev').trim();
  if (!v || v.toLowerCase() === 'off') return null;
  const m = /^(?:https?:\/\/)?(?:t\.me\/)?@?([A-Za-z]\w{3,})\/?$/.exec(v);
  return m ? m[1] : null;
};

async function sendRecommendation(uid) {
  const name = recommendChannel();
  if (!name) return;
  return send(
    uid,
    '💡 <b>Tavsiya</b>\n\n' +
      `📢 <b>@${esc(name)}</b> kanaliga obuna bo‘ling!\n\n` +
      'Kanalda muntazam yoritib boriladi:\n' +
      '⚡️ institut hayotiga oid tezkor yangiliklar;\n' +
      '💻 dasturlash va IT bo‘yicha foydali ma’lumotlar;\n' +
      '🚀 startap loyihalar va yangi g‘oyalar;\n' +
      '🔬 ilmiy ishlar, tanlovlar va grantlar haqidagi xabarlar.\n\n' +
      'Eng muhim yangiliklardan birinchilardan bo‘lib xabardor bo‘ling! 👇',
    { reply_markup: { inline_keyboard: [[{ text: '📢 Kanalga o‘tish', url: `https://t.me/${name}` }]] } },
  );
}

// ───────────────────────── admin: so‘rovnoma yaratish ─────────────────────────

const ADMIN_HELP =
  '👋 <b>So‘rovnoma boti</b>\n\n' +
  '/new — yangi so‘rovnoma yaratish\n' +
  '/kanallar — faol so‘rovnomalarning majburiy kanallari\n' +
  '/stats — umumiy statistika\n' +
  '/results <i>ID</i> — so‘rovnoma statistikasi\n' +
  '/reja — faol so‘rovnoma variantlariga reja kiritish\n' +
  '/tahrir — variantlar nomini o‘zgartirish, yangi variant qo‘shish\n' +
  '/qogoz — qog‘oz variantda yig‘ilgan ovozlarni variantlarga qo‘shish\n' +
  '/audit — nakrutka (soxta ovoz) auditi: qaysi variantda shubhali belgilar bor\n' +
  '/royxat — kim kimga ovoz bergan, kanaldan chiqib ketganlar\n' +
  '/chiqqanlar — chiqib ketish statistikasi (qaysi kanaldan nechta)\n' +
  '/eslatma — chiqib ketganlarga «kanalga qayting, ovozingiz tiklanadi» xabarini yuborish\n' +
  '/bloklaganlar — botni bloklaganlar ro‘yxati va haqiqiy holatni tekshirish\n' +
  '/yuborilmadi — eslatma kimlarga yuborilmadi / yuborildi (ism, username, sabab)\n' +
  '/deadline <i>ID 25.12.2026 18:00</i> — muddatni o‘zgartirish\n' +
  '/close <i>ID</i> — ovoz berishni yakunlash\n' +
  '/open <i>ID</i> — ovoz berishni qayta ochish\n' +
  '/cancel — joriy amalni bekor qilish';

const USER_HELLO =
  '✅ Assalomu alaykum! Botdan foydalanishingiz mumkin.\n\n' +
  'Ovoz berish uchun kanaldagi so‘rovnoma postidan o‘zingiz tanlagan variant tugmasini bosing.';

const OPTIONS_PROMPT =
  `📝 Endi <b>variantlarni</b> yuboring — har birini <b>yangi qatordan</b> (2 tadan ${MAX_OPTIONS} tagacha):\n\n` +
  '<code>1-variant\n2-variant\n3-variant</code>';

async function saveState(uid, st) {
  await db().set(stateKey(uid), st, { ex: STATE_TTL });
}

// ── albom: 2–10 ta rasm. Telegram albomga tugma qo‘yishga ruxsat bermaydi, shuning uchun kanalga
// avval albom, darhol ostiga matn va ovoz tugmalari bilan so‘rovnoma posti chiqadi ──
const MAX_ALBUM = 10;
const albumKey = (uid) => `album:${uid}`;

async function albumPhoto(m) {
  const uid = m.from.id;
  // Albomdagi rasmlar bir vaqtda keladi — har birini alohida maydonga yozamiz (bir-birini o‘chirmaydi)
  await db().hset(albumKey(uid), {
    [m.message_id]: {
      f: m.photo[m.photo.length - 1].file_id,
      c: m.caption || null,
      e: m.caption_entities || null,
    },
  });
  // Har bir albomga bitta javob
  if (!(await db().set(`albumack:${m.media_group_id}`, 1, { nx: true, ex: 600 }))) return;
  return send(
    uid,
    '🖼 <b>Albom qabul qilinmoqda…</b>\n\n' +
      `Barcha rasmlar yuklanib bo‘lgach «✅ Davom etish» ni bosing (ko‘pi bilan ${MAX_ALBUM} ta rasm).\n` +
      'Yana rasm qo‘shmoqchi bo‘lsangiz — hozir yuboring.\n\n' +
      '📌 Kanalda avval albom, darhol ostida matn va ovoz berish tugmalari bilan so‘rovnoma posti chiqadi.',
    {
      reply_markup: {
        inline_keyboard: [[{ text: '✅ Davom etish', callback_data: 'alb' }], [{ text: '❌ Bekor qilish', callback_data: 'cancel' }]],
      },
    },
  );
}

async function albumDone(q) {
  const uid = q.from.id;
  const ctx = { user: q.from, cbq: q };
  const st = await db().get(stateKey(uid));
  if (!st || st.step !== 'photo') return answer(q, 'Bu amal eskirgan.', true);
  const all = (await db().hgetall(albumKey(uid))) || {};
  const items = Object.entries(all)
    .sort((a, b) => Number(a[0]) - Number(b[0])) // yuborilgan tartibda
    .map(([, v]) => v);
  if (!items.length) return answer(q, 'Rasm topilmadi — qaytadan yuboring.', true);
  await db().del(albumKey(uid));
  const photos = items.slice(0, MAX_ALBUM).map((v) => v.f);
  if (photos.length === 1) {
    st.photo = photos[0];
    st.photos = null;
  } else {
    st.photos = photos;
    st.photo = null;
  }
  const note =
    `✅ <b>${photos.length} ta rasm</b> qabul qilindi.` +
    (items.length > MAX_ALBUM ? `\n⚠️ Faqat dastlabki ${MAX_ALBUM} tasi olindi (Telegram albom cheklovi).` : '');
  const cap = items.find((v) => v.c);
  if (cap) {
    st.text = cap.c;
    st.entities = cap.e || [];
    st.step = 'options';
    await saveState(uid, st);
    await respond(ctx, note + '\n📝 Rasm ostidagi matn so‘rovnoma matni sifatida olindi.');
    return send(uid, OPTIONS_PROMPT);
  }
  st.step = 'text';
  await saveState(uid, st);
  await respond(ctx, note);
  return send(uid, '✍️ Endi so‘rovnoma <b>matnini</b> yuboring.');
}

// Rasm osti matni cheklovi (Telegram): undan uzun matn rasm ostida emas, alohida xabarda chiqadi
const CAPTION_MAX = 1024;

// Kanalga (yoki ko‘rinish uchun adminga) joylash: bitta rasm — rasm + tugmalar; albom yoki uzun matn —
// avval rasm(lar), darhol ostida matn + tugmalar
async function postPoll(chatId, p, reply_markup) {
  if (!p.photos?.length && (p.text || '').length <= CAPTION_MAX) {
    return {
      msg: await tg('sendPhoto', {
        chat_id: chatId,
        photo: p.photo,
        caption: p.text,
        caption_entities: p.entities,
        reply_markup,
      }),
      albumIds: null,
    };
  }
  const album = p.photos?.length
    ? await tg('sendMediaGroup', { chat_id: chatId, media: p.photos.map((f) => ({ type: 'photo', media: f })) })
    : [await tg('sendPhoto', { chat_id: chatId, photo: p.photo })];
  const albumIds = (album || []).map((x) => x.message_id);
  try {
    const msg = await tg('sendMessage', {
      chat_id: chatId,
      text: p.text,
      entities: p.entities,
      link_preview_options: { is_disabled: true },
      reply_markup,
    });
    return { msg, albumIds };
  } catch (e) {
    // So‘rovnoma posti chiqmasa — yolg‘iz qolgan rasm(lar)ni o‘chiramiz
    for (const mid of albumIds) await tg('deleteMessage', { chat_id: chatId, message_id: mid }).catch(() => {});
    throw e;
  }
}

async function wizard(m, st) {
  const uid = m.from.id;

  if (st.step === 'edit_options') {
    const poll = await db().get(pollKey(st.pollId));
    if (!poll) {
      await db().del(stateKey(uid));
      return send(uid, '❗️ So‘rovnoma topilmadi.');
    }
    if (!m.text) return send(uid, editPrompt(poll));
    return saveOptionEdits(uid, poll, m.text);
  }

  if (st.step === 'mem_ch') {
    const [r] = channelRefs(m);
    if (!r) return send(uid, '📢 Kanalni yuboring: <code>@kanal</code> yoki <code>https://t.me/kanal</code>.\nBekor qilish: /cancel');
    if (r.err) return send(uid, '❗️ ' + REF_ERR[r.err](r.raw) + '\nBekor qilish: /cancel');
    const res = await resolveChannel(r.ref);
    if (res.err) return send(uid, '❗️ ' + res.err + '\n\nBoshqa kanal yuboring yoki /cancel');
    await db().del(stateKey(uid));
    return memberCheck({ user: m.from }, st.pollId, res.ch);
  }

  if (st.step === 'edit_paper') {
    const poll = await db().get(pollKey(st.pollId));
    if (!poll) {
      await db().del(stateKey(uid));
      return send(uid, '❗️ So‘rovnoma topilmadi.');
    }
    if (!m.text) return send(uid, await paperPrompt(poll));
    return paperInput(m.from, poll, m.text);
  }

  if (st.step === 'edit_targets') {
    const poll = await db().get(pollKey(st.pollId));
    if (!poll) {
      await db().del(stateKey(uid));
      return send(uid, '❗️ So‘rovnoma topilmadi.');
    }
    if (!m.text) return send(uid, rejaPrompt(poll, await getCounts(poll.id)));
    return saveTargets(uid, poll, m.text);
  }

  if (st.step === 'photo') {
    if (!m.photo) return send(uid, '🖼 Iltimos, so‘rovnoma uchun <b>rasm</b> yuboring (bekor qilish: /cancel).');
    // Bir nechta rasm birga (albom) yuborilsa — har biri alohida keladi, yig‘ib boramiz
    if (m.media_group_id) return albumPhoto(m);
    st.photo = m.photo[m.photo.length - 1].file_id;
    st.photos = null;
    if (m.caption) {
      st.text = m.caption;
      st.entities = m.caption_entities || [];
      st.step = 'options';
      await saveState(uid, st);
      return send(uid, OPTIONS_PROMPT);
    }
    st.step = 'text';
    await saveState(uid, st);
    return send(uid, '✍️ Endi so‘rovnoma <b>matnini</b> yuboring.');
  }

  if (st.step === 'text') {
    if (!m.text) return send(uid, '✍️ Iltimos, so‘rovnoma matnini oddiy matn ko‘rinishida yuboring.');
    // 1024 belgidan uzun matn rasm ostida emas, rasmdan keyin alohida xabar bo‘lib chiqadi (4096 gacha)
    if (m.text.length > 4000) {
      return send(uid, `❗️ Matn juda uzun (${m.text.length} belgi). Ko‘pi bilan 4000 belgi.`);
    }
    st.text = m.text;
    st.entities = m.entities || [];
    st.step = 'options';
    await saveState(uid, st);
    if (!st.photos && m.text.length > CAPTION_MAX) {
      await send(
        uid,
        `ℹ️ Matn ${m.text.length} belgi — rasm ostiga sig‘maydi (Telegram cheklovi 1024). ` +
          'Shuning uchun kanalda avval rasm, darhol ostida matn va ovoz berish tugmalari chiqadi.',
      );
    }
    return send(uid, OPTIONS_PROMPT);
  }

  if (st.step === 'options') {
    if (!m.text) return send(uid, OPTIONS_PROMPT);
    const options = m.text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (options.length < 2) return send(uid, '❗️ Kamida 2 ta variant kiriting (har birini yangi qatordan).');
    if (options.length > MAX_OPTIONS) return send(uid, `❗️ Ko‘pi bilan ${MAX_OPTIONS} ta variant bo‘lishi mumkin.`);
    const long = options.find((o) => o.length > MAX_OPTION_LEN);
    if (long) return send(uid, `❗️ Variant juda uzun (maks. ${MAX_OPTION_LEN} belgi):\n${esc(long)}`);

    st.options = options;
    st.step = 'targets';
    await saveState(uid, st);
    return send(uid, TARGETS_PROMPT(options));
  }

  if (st.step === 'targets') {
    let targets = null;
    if (m.text?.trim().toLowerCase() !== '/skip') {
      targets = parseTargets(m.text, st.options.length);
      if (!targets) return send(uid, '❗️ Noto‘g‘ri format.\n\n' + TARGETS_PROMPT(st.options));
    }
    st.targets = targets;
    st.step = 'deadline';
    await saveState(uid, st);
    return send(uid, DEADLINE_PROMPT);
  }

  if (st.step === 'deadline') {
    let deadline = null;
    if (m.text?.trim().toLowerCase() !== '/skip') {
      deadline = parseDeadline(m.text);
      if (!deadline) return send(uid, '❗️ Noto‘g‘ri format.\n\n' + DEADLINE_PROMPT);
      if (deadline <= Date.now() + 60e3)
        return send(uid, '❗️ Muddat kelajakdagi vaqt bo‘lishi kerak.\n\n' + DEADLINE_PROMPT);
    }
    st.deadline = deadline;
    st.step = 'post';
    return askPost(uid, st);
  }

  if (st.step === 'post') {
    const [r] = channelRefs(m);
    if (!r) return askPost(uid, st);
    if (r.err) return askPost(uid, st, '❗️ ' + REF_ERR[r.err](r.raw));
    return choosePost(uid, st, r.ref);
  }

  if (st.step === 'channels') {
    const t = (m.text || '').trim().toLowerCase();
    if (t === '/skip' || t === '/done' || t === 'tayyor') return channelsDone({ user: m.from }, st);
    const refs = channelRefs(m);
    if (!refs.length) return send(uid, ...(await channelsView(st)));
    const notes = [];
    for (const r of refs) {
      if (r.err) {
        notes.push('❗️ ' + REF_ERR[r.err](r.raw));
        continue;
      }
      const res = await resolveChannel(r.ref);
      if (res.err) {
        notes.push('❗️ ' + res.err);
        continue;
      }
      if ((st.post && sameCh(res.ch, st.post)) || st.req.some((c) => sameCh(c, res.ch))) {
        notes.push(`ℹ️ ${esc(await chLabel(res.ch))} — ro‘yxatda bor.`);
        continue;
      }
      st.req.push(res.ch);
      notes.push(`✅ Qo‘shildi: <b>${esc(await chLabel(res.ch))}</b>`);
    }
    await saveState(uid, st);
    return send(uid, ...(await channelsView(st, notes.join('\n'))));
  }

  if (st.step === 'confirm') return send(uid, 'Yuqoridagi «✅ Joylash» yoki «❌ Bekor qilish» tugmasini bosing.');
}

// Reja: bitta son (hammasiga) yoki har bir variant uchun alohida son. 0 — reja yo‘q
function parseTargets(text, n) {
  const nums = (text || '').match(/\d+/g)?.map(Number);
  if (!nums) return null;
  if (nums.length === 1) return Array(n).fill(nums[0]);
  if (nums.length === n) return nums;
  return null;
}

const TARGETS_PROMPT = (options) =>
  '🎯 Endi har bir variant uchun <b>reja (maqsad)</b> ni yuboring — nechta ovoz to‘plashi kerak:\n\n' +
  '• hammasiga bir xil: <code>130</code>\n' +
  `• har biriga alohida (${options.length} ta son, tartib bilan, har biri yangi qatordan):\n<code>${options
    .slice(0, 3)
    .map((_, i) => 100 + i * 10)
    .join('\n')}${options.length > 3 ? '\n…' : ''}</code>\n\n` +
  'Reja kerak bo‘lmasa: /skip';

const DEADLINE_PROMPT =
  '⏳ <b>Ovoz berish muddatini</b> yuboring (Toshkent vaqti):\n\n' +
  '• aniq sana va vaqt: <code>25.12.2026 18:00</code>\n' +
  '• yoki davomiyligi: <code>3 kun</code>, <code>12 soat</code>, <code>30 daqiqa</code>\n\n' +
  'Muddatsiz bo‘lsa: /skip';

const deadlineLine = (ts) =>
  ts ? `⏳ Muddat: <b>${fmtDate(ts)}</b> gacha (qoldi ${fmtLeft(ts - Date.now())})` : '⏳ Muddat: yo‘q';

// ── so‘rovnoma kanallari: qayerga joylanadi va qaysi kanallarga a’zolik shart ──

async function recentPosts() {
  const out = [];
  for (const pid of await db().lrange('polls', 0, 9)) {
    const p = await db().get(pollKey(pid));
    if (p) out.push(pollPostChannel(p));
  }
  return out;
}

async function askPost(uid, st, note = '') {
  const sugg = [];
  for (const ch of await recentPosts())
    if (ch && !sugg.some((c) => sameCh(c, ch))) sugg.push(ch);
  st.sugg = sugg.slice(0, 5);
  st.step = 'post';
  await saveState(uid, st);
  const kb = [];
  for (let i = 0; i < st.sugg.length; i++) kb.push([{ text: `📢 ${await chLabel(st.sugg[i])}`, callback_data: `wp:${i}` }]);
  return send(
    uid,
    (note ? note + '\n\n' : '') +
      '📢 <b>So‘rovnoma qaysi kanalga joylansin?</b>\n\n' +
      (kb.length ? 'Quyidagi tugmadan tanlang yoki boshqa kanalni yuboring:\n' : 'Kanalni yuboring:\n') +
      '• <code>@kanal</code> yoki <code>https://t.me/kanal</code>\n' +
      '• yopiq kanal bo‘lsa — o‘sha kanaldan biror postni shu yerga <b>forward</b> qiling\n\n' +
      '⚠️ Bot o‘sha kanalda <b>admin</b> bo‘lishi va post joylash huquqiga ega bo‘lishi kerak.\n' +
      'Bekor qilish: /cancel',
    kb.length ? { reply_markup: { inline_keyboard: kb } } : {},
  );
}

async function choosePost(uid, st, ref) {
  const res = await resolveChannel(ref, { post: true });
  if (res.err) return askPost(uid, st, '❗️ ' + res.err);
  st.post = res.ch;
  st.postReq = true;
  st.step = 'channels';
  st.mode = 'new';
  // Oxirgi so‘rovnoma kanallari «📋 Avvalgidek» tugmasida taklif qilinadi, lekin admin o‘zi tanlaydi
  st.req = [];
  await saveState(uid, st);
  return send(uid, ...(await channelsView(st, `✅ Post kanali: <b>${esc(await chLabel(res.ch))}</b>`)));
}

// Majburiy kanallar ro‘yxati (yangi so‘rovnoma yoki faol so‘rovnomani tahrirlash)
async function channelsView(st, note = '') {
  const list = [];
  const postReq = st.postReq !== false;
  if (st.post && postReq) list.push(`1. <b>${esc(await chLabel(st.post))}</b> — post kanali (majburiy)`);
  for (const ch of st.req) list.push(`${list.length + 1}. <b>${esc(await chLabel(ch))}</b>`);
  const postNote =
    st.post && !postReq
      ? `\n📢 Post kanali <b>${esc(await chLabel(st.post))}</b> — <b>majburiy emas</b> (post faqat shu yerda chiqadi).`
      : '';
  const head =
    st.mode === 'poll'
      ? `🔐 <b>So‘rovnoma #${st.pollId} — majburiy kanallar</b>`
      : '🔐 <b>Ovoz berish uchun qaysi kanallarga a’zo bo‘lish shart?</b>';
  const text =
    (note ? note + '\n\n' : '') +
    `${head}\n\n` +
    `<b>Hozirgi ro‘yxat:</b>\n${list.join('\n') || '— bo‘sh — (hamma ovoz bera oladi)'}${postNote}\n\n` +
    'Kanal qo‘shish uchun yuboring (bir nechtasini har birini yangi qatordan):\n' +
    '• <code>@kanal</code> yoki <code>https://t.me/kanal</code>\n' +
    '• yopiq kanal — undan biror postni shu yerga <b>forward</b> qiling\n' +
    '⚠️ Bot har bir kanalda <b>admin</b> bo‘lishi shart.\n\n' +
    'Tugatgach — «✅ Tayyor» tugmasini bosing.';
  const kb = [[{ text: '✅ Tayyor', callback_data: 'wc:done' }]];
  if (st.post) {
    kb.push([
      postReq
        ? { text: '🔓 Post kanalini majburiy qilmaslik', callback_data: 'wc:post' }
        : { text: '🔒 Post kanalini ham majburiy qilish', callback_data: 'wc:post' },
    ]);
  }
  if (st.mode === 'new') {
    const extra = (await lastPollChannels()).filter((c) => !sameCh(c, st.post));
    const same = extra.length === st.req.length && extra.every((c) => st.req.some((x) => sameCh(x, c)));
    if (extra.length && !same) {
      const names = [];
      for (const c of extra) names.push(c.startsWith('@') ? c : (await channelInfo(c)).title);
      kb.push([{ text: `📋 Avvalgidek: + ${names.join(', ')}`.slice(0, 60), callback_data: 'wc:def' }]);
    }
  }
  if (st.req.length) kb.push([{ text: '🗑 Qo‘shimchalarni olib tashlash', callback_data: 'wc:clr' }]);
  kb.push([{ text: '❌ Bekor qilish', callback_data: 'cancel' }]);
  return [text, { reply_markup: { inline_keyboard: kb } }];
}

async function channelsCallback(q, action) {
  const uid = q.from.id;
  const ctx = { user: q.from, cbq: q };
  const st = await db().get(stateKey(uid));
  if (!st || st.step !== 'channels') return answer(q, 'Bu amal eskirgan.', true);
  if (action === 'done') return channelsDone(ctx, st);
  if (action === 'clr') st.req = [];
  if (action === 'post') st.postReq = st.postReq === false;
  let note = '';
  if (action === 'def') {
    const notes = [];
    st.req = [];
    for (const c of (await lastPollChannels()).filter((c) => !sameCh(c, st.post))) {
      const res = await resolveChannel(c);
      if (res.err) notes.push('❗️ ' + res.err);
      else st.req.push(res.ch);
    }
    note = notes.join('\n');
  }
  await saveState(uid, st);
  const [text, extra] = await channelsView(st, note);
  return respond(ctx, text, extra.reply_markup);
}

async function channelsDone(ctx, st) {
  const uid = ctx.user.id;
  const channels = [...(st.post && st.postReq !== false ? [st.post] : []), ...st.req];
  if (st.mode === 'new') {
    st.channels = channels;
    st.step = 'confirm';
    await saveState(uid, st);
    if (ctx.cbq) await answer(ctx.cbq).catch(() => {});
    return sendPreview(uid, st);
  }
  await db().del(stateKey(uid));
  const names = [];
  for (const c of channels) names.push(`• <b>${esc(await chLabel(c))}</b>`);
  const poll = await db().get(pollKey(st.pollId));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  poll.channels = channels;
  await db().set(pollKey(poll.id), poll);
  return respond(
    ctx,
    `✅ <b>So‘rovnoma #${poll.id} majburiy kanallari yangilandi:</b>\n` +
      (names.join('\n') || '— yo‘q: a’zolik talab qilinmaydi, hamma ovoz bera oladi') +
      '\n\nYangi ovozlar va kanaldan chiqib ketish nazorati endi shu ro‘yxat bo‘yicha ishlaydi. ' +
      'Allaqachon berilgan ovozlarga ta’sir qilmaydi.',
    backMarkup(poll),
  );
}

// /kanallar — faol so‘rovnomalar kanallari (har biri /new da kiritilgan)
async function kanallarCommand(m) {
  const kb = [];
  const polls = [];
  for (const pid of await db().lrange('polls', 0, 19)) {
    const p = await db().get(pollKey(pid));
    if (p && !p.closed && !isExpired(p)) polls.push(p);
  }
  const pl = [];
  for (const p of polls) {
    const ch = [];
    for (const c of await pollChannels(p)) ch.push(esc(await chLabel(c)));
    pl.push(
      `<b>#${p.id}</b> ${esc(pollTitle(p).slice(0, 40))}\n   📢 post: ${esc(await chLabel(pollPostChannel(p)))}\n   🔐 majburiy: ${ch.join(', ') || 'yo‘q'}`,
    );
    kb.push([{ text: `✏️ #${p.id} majburiy kanallarini o‘zgartirish`, callback_data: `kch:${p.id}` }]);
  }
  return send(
    m.from.id,
    '⚙️ <b>Kanallar</b>\n\n' +
      (pl.length ? '<b>Faol so‘rovnomalar:</b>\n' + pl.join('\n\n') : 'Faol so‘rovnoma yo‘q.') +
      '\n\n<i>Majburiy kanallar faqat so‘rovnoma yaratishda (/new) kiritiladi. Botdan foydalanish (/start) uchun ' +
      'faol so‘rovnomalarning kanallariga a’zolik tekshiriladi.</i>',
    kb.length ? { reply_markup: { inline_keyboard: kb } } : {},
  );
}

async function openChannelsEdit(q, id) {
  const uid = q.from.id;
  if (!id) return answer(q, 'Bu amal eskirgan.', true);
  const poll = await db().get(pollKey(id));
  if (!poll) return answer(q, '❗️ So‘rovnoma topilmadi.', true);
  const post = pollPostChannel(poll);
  const st = {
    step: 'channels',
    mode: 'poll',
    pollId: id,
    post,
    req: (await pollChannels(poll)).filter((c) => !sameCh(c, post)),
    postReq: (await pollChannels(poll)).some((c) => sameCh(c, post)),
  };
  await saveState(uid, st);
  const [text, extra] = await channelsView(st);
  return respond({ user: q.from, cbq: q }, text, extra.reply_markup);
}

async function sendPreview(uid, st) {
  const { options } = st;
  await postPoll(uid, st, { inline_keyboard: options.map((o) => [{ text: o, callback_data: 'noop' }]) });
  const plan = st.targets
    ? '🎯 Reja:\n' + options.map((o, i) => `• ${esc(o)} — ${st.targets[i] || 'yo‘q'}`).join('\n')
    : '🎯 Reja: yo‘q';
  const post = st.post || cfg().postChannel;
  const req = [];
  for (const c of Array.isArray(st.channels) ? st.channels : [post]) req.push(esc(await chLabel(c)));
  return send(
    uid,
    `👆 Post shunday ko‘rinadi.${st.photos ? `\n🖼 Albom: ${st.photos.length} ta rasm, ostida so‘rovnoma posti.` : (st.text || '').length > CAPTION_MAX ? '\n🖼 Rasm, ostida so‘rovnoma posti (matn uzun).' : ''}\n\n${plan}\n${deadlineLine(st.deadline)}\n` +
      `📢 Post kanali: <b>${esc(await chLabel(post))}</b>\n` +
      `🔐 Ovoz berish uchun majburiy: <b>${req.join(', ') || 'yo‘q (hamma ovoz bera oladi)'}</b>\n\nKanalga joylaymizmi?`,
    {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Joylash', callback_data: 'pub' },
            { text: '❌ Bekor qilish', callback_data: 'cancel' },
          ],
        ],
      },
    },
  );
}

async function publish(q) {
  const uid = q.from.id;
  // getdel — tugma ikki marta bosilsa ham post bir marta joylanadi
  const st = await db().getdel(stateKey(uid));
  if (!st || st.step !== 'confirm') return answer(q, 'Bu amal eskirgan. /new bilan qaytadan boshlang.', true);
  if (st.deadline && st.deadline <= Date.now()) {
    st.step = 'deadline';
    await saveState(uid, st);
    await answer(q, 'Muddat o‘tib ketgan!', true);
    return send(uid, '❗️ Kiritilgan muddat o‘tib ketdi. Yangi muddat kiriting.\n\n' + DEADLINE_PROMPT);
  }

  const id = await db().incr('poll:seq');
  const poll = {
    id,
    photo: st.photo || null,
    photos: st.photos || null,
    text: st.text,
    entities: st.entities,
    options: st.options,
    targets: st.targets || null,
    deadline: st.deadline || null,
    postChannel: st.post || cfg().postChannel,
    channels: Array.isArray(st.channels) ? st.channels : null,
    closed: false,
    createdBy: uid,
    createdAt: Date.now(),
  };
  try {
    const { msg, albumIds } = await postPoll(poll.postChannel, poll, await pollKeyboard(poll, {}));
    poll.albumIds = albumIds;
    poll.chatId = msg.chat.id;
    poll.chatUsername = msg.chat.username || null;
    poll.messageId = msg.message_id;
  } catch (e) {
    await saveState(uid, st);
    await answer(q, 'Xatolik!');
    return send(
      uid,
      `❌ Kanalga joylab bo‘lmadi:\n<code>${esc(e.message)}</code>\n\n` +
        'Bot kanalga <b>admin</b> qilinganini (post joylash huquqi bilan) tekshirib, «✅ Joylash» ni qayta bosing.',
    );
  }
  if (!poll.channels) poll.channels = [poll.postChannel];
  await db().set(pollKey(id), poll);
  await db().lpush('polls', id);
  await respond(
    { user: q.from, cbq: q },
    `✅ So‘rovnoma <b>#${id}</b> kanalga joylandi.\n\nNatijalar: /results ${id}`,
    backMarkup(poll),
  );
}

// ───────────────────────── admin: boshqaruv ─────────────────────────

const status = (poll) =>
  poll.closed ? (poll.closedReason === 'deadline' ? '⏰ muddati tugagan' : '🔒 yakunlangan') : '🟢 faol';

const pct = (a, b) => (b ? Math.round((a * 100) / b) : 0);
const bar = (p) => {
  const f = Math.min(10, Math.round(p / 10));
  return '▓'.repeat(f) + '░'.repeat(10 - f);
};
const sumOf = (o) => Object.values(o || {}).reduce((a, b) => a + Number(b), 0);
const target = (poll, i) => Number(poll.targets?.[i] || 0);

async function pollStats(poll) {
  const counts = await getCounts(poll.id);
  const paper = await getPaper(poll.id);
  const left = (await db().hgetall(leftKey(poll.id))) || {};
  const rows = poll.options.map((opt, i) => ({
    opt,
    n: Number(counts[i] || 0),
    paper: Number(paper[i] || 0),
    goal: target(poll, i),
    left: Number(left[i] || 0),
  }));
  return {
    rows,
    total: rows.reduce((a, r) => a + r.n, 0),
    goal: rows.reduce((a, r) => a + r.goal, 0),
    left: rows.reduce((a, r) => a + r.left, 0),
    paper: rows.reduce((a, r) => a + r.paper, 0),
  };
}

// Bitta so‘rovnoma bo‘yicha batafsil statistika
async function resultsView(id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return null;
  const st = await pollStats(poll);
  const compact = st.rows.length > COMPACT_FROM;
  const rk = ranks(Object.fromEntries(st.rows.map((x, i) => [i, x.n])), st.rows.length);
  const label = (i) => `${i + 1}. ${medalOf(rk[i]) ? medalOf(rk[i]) + ' ' : ''}<b>${esc(st.rows[i].opt)}</b>`;
  const lines = st.rows.map((r, i) => {
    if (compact) {
      let line = `${label(i)} — ${r.n}`;
      if (r.goal) line += `/${r.goal} (${pct(r.n, r.goal)}%) ${PLAN_MARK[planStyle(r.n, r.goal)]}`;
      else line += ` (${pct(r.n, st.total)}%)`;
      if (r.paper) line += ` 📝${r.paper}`;
      if (r.left) line += ` 🚪−${r.left}`;
      return line;
    }
    let line = `${label(i)}\n`;
    if (r.goal) {
      const p = pct(r.n, r.goal);
      line += `${PLAN_MARK[planStyle(r.n, r.goal)]} ${bar(p)} <b>${r.n}</b> / ${r.goal} (${p}%)`;
      line += r.n >= r.goal ? ' ✅ bajarildi' : ` · qoldi ${r.goal - r.n}`;
    } else {
      const p = pct(r.n, st.total);
      line += `${bar(p)} <b>${r.n}</b> ta (${p}%)`;
    }
    if (r.paper) line += `\n📱 bot orqali: ${r.n - r.paper} · 📝 qog‘oz: ${r.paper}`;
    if (r.left) line += `\n🚪 kanaldan chiqib ketgani uchun ayirildi: ${r.left}`;
    return line;
  });
  let summary = `Jami ovozlar: <b>${st.total}</b>`;
  if (st.goal) summary += ` / ${st.goal} reja (${pct(st.total, st.goal)}%)`;
  if (st.paper) summary += `\n📱 Bot orqali: <b>${st.total - st.paper}</b> · 📝 Qog‘oz: <b>${st.paper}</b>`;
  if (st.left) summary += `\n🚪 Chiqib ketganlar tufayli ayirilgan: <b>${st.left}</b>`;
  if (st.goal) summary += `\nRanglar: ${planLegend()}`;
  const title = (poll.text || '').split('\n')[0].slice(0, 80);
  const link = postLink(poll);
  const kb = [
    [
      { text: '🔄 Yangilash', callback_data: `res:${id}` },
      { text: '📈 Umumiy', callback_data: 'stats' },
    ],
  ];
  kb.push([{ text: '👥 Kim kimga ovoz bergan', callback_data: `vt:${id}:0:0` }]);
  if (!poll.closed) kb.push([{ text: '🎯 Rejani o‘zgartirish', callback_data: `reja:${id}` }]);
  kb.push([{ text: '✏️ Variantlarni tahrirlash', callback_data: `edt:${id}` }]);
  kb.push([{ text: '📝 Qog‘oz ovozlarni kiritish', callback_data: `pp:${id}` }]);
  if (link) kb.push([{ text: '↩️ Postga o‘tish', url: link }]);
  return {
    text:
      `📊 <b>So‘rovnoma #${id}</b> ${status(poll)}\n<i>${esc(title)}</i>\n` +
      (poll.deadline && !poll.closed
        ? `${deadlineLine(poll.deadline)}\n`
        : poll.deadline
          ? `⏳ Muddat: ${fmtDate(poll.deadline)}\n`
          : '') +
      '\n' +
      `${lines.join(compact ? '\n' : '\n\n')}\n\n${summary}\n\n🕒 ${timeNow()}`,
    markup: { inline_keyboard: kb },
  };
}

// Barcha so‘rovnomalar bo‘yicha umumiy statistika
async function statsView() {
  const ids = await db().lrange('polls', 0, 19);
  if (!ids.length) return { text: 'Hali so‘rovnomalar yo‘q. Yaratish: /new' };
  let total = 0,
    paper = 0,
    goal = 0,
    left = 0,
    active = 0;
  const lines = [];
  const buttons = [];
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (!poll) continue;
    const st = await pollStats(poll);
    total += st.total;
    paper += st.paper;
    goal += st.goal;
    left += st.left;
    if (!poll.closed) active++;
    const title = (poll.text || '').split('\n')[0].slice(0, 35);
    let line = `<b>#${id}</b> ${poll.closed ? (poll.closedReason === 'deadline' ? '⏰' : '🔒') : '🟢'} ${esc(title)}\n     ${st.total} ta ovoz`;
    if (st.goal) line += ` / ${st.goal} (${pct(st.total, st.goal)}%)`;
    if (st.paper) line += ` · 📝 ${st.paper}`;
    if (st.left) line += ` · 🚪 −${st.left}`;
    if (poll.deadline && !poll.closed) line += `\n     ⏳ qoldi ${fmtLeft(poll.deadline - Date.now())}`;
    lines.push(line);
    buttons.push({ text: `#${id}`, callback_data: `res:${id}` });
  }
  let head = `📈 <b>Umumiy statistika</b>\n\nSo‘rovnomalar: <b>${lines.length}</b> (faol: ${active})\nJami ovozlar: <b>${total}</b>`;
  if (paper) head += ` (📝 qog‘oz: ${paper})`;
  if (goal) head += `\nJami reja: <b>${goal}</b> — bajarilishi ${pct(total, goal)}%`;
  head += `\n🚪 Kanaldan chiqib ketganlar tufayli ayirilgan: <b>${left}</b>`;
  const kb = [];
  for (let i = 0; i < buttons.length; i += 5) kb.push(buttons.slice(i, i + 5));
  kb.push([{ text: '🔄 Yangilash', callback_data: 'stats' }]);
  return {
    text: `${head}\n\n${lines.join('\n\n')}\n\nBatafsil ko‘rish uchun so‘rovnoma raqamini bosing.\n🕒 ${timeNow()}`,
    markup: { inline_keyboard: kb },
  };
}

async function showResults(ctx, id) {
  const view = await resultsView(id);
  if (!view) return respond(ctx, '❗️ So‘rovnoma topilmadi. Masalan: /results 1');
  return respond(ctx, view.text, view.markup);
}

async function showStats(ctx) {
  const view = await statsView();
  return respond(ctx, view.text, view.markup);
}

// /target ID 130        — hamma variantlar uchun reja
// /target ID 2 150      — 2-variant uchun reja
async function setTarget(uid, args) {
  const [id, a, b] = args.map(Number);
  const poll = await db().get(pollKey(id));
  if (!poll || !Number.isInteger(a) || a < 0) {
    return send(
      uid,
      '❗️ Foydalanish:\n<code>/target ID 130</code> — hamma variantlarga\n<code>/target ID 2 150</code> — 2-variantga',
    );
  }
  const targets = poll.targets ? [...poll.targets] : Array(poll.options.length).fill(0);
  if (args.length >= 3) {
    if (!Number.isInteger(b) || b < 0 || a < 1 || a > poll.options.length) {
      return send(uid, `❗️ Variant raqami 1 dan ${poll.options.length} gacha bo‘lishi kerak.`);
    }
    targets[a - 1] = b;
  } else {
    targets.fill(a);
  }
  poll.targets = targets;
  await db().set(pollKey(id), poll);
  await refreshPost(poll);
  return showResults({ user: { id: uid } }, id);
}

// ───────────────────────── /reja — faol so‘rovnomaga reja kiritish ─────────────────────────

// Qabul qilinadigan formatlar:
//   130                  — hamma variantlarga
//   har qatorda bitta son — har bir variantga tartib bilan (variantlar soni bilan teng)
//   2=150 yoki 2=150, 5=200 — faqat ko‘rsatilgan variant(lar)ga
function applyTargetInput(poll, text) {
  const n = poll.options.length;
  const t = String(text || '').trim();
  const current = hasPlan(poll) ? poll.targets.map(Number) : Array(n).fill(0);
  const pairs = [...t.matchAll(/(\d+)\s*[=:]\s*(\d+)/g)];
  if (pairs.length) {
    const next = [...current];
    for (const [, k, v] of pairs) {
      const idx = Number(k) - 1;
      if (idx < 0 || idx >= n) return { error: `Variant raqami 1 dan ${n} gacha bo‘lishi kerak (siz: ${k}).` };
      next[idx] = Number(v);
    }
    return { targets: next };
  }
  const nums = t.match(/\d+/g)?.map(Number);
  if (!nums) return { error: 'Son topilmadi.' };
  if (nums.length === 1) return { targets: Array(n).fill(nums[0]) };
  if (nums.length === n) return { targets: nums };
  return { error: `${nums.length} ta son yuborildi, variantlar esa ${n} ta.` };
}

function rejaPrompt(poll, counts) {
  const n = poll.options.length;
  const lines = poll.options.map((o, i) => {
    const goal = Number(poll.targets?.[i] || 0);
    const v = Number(counts[i] || 0);
    return `${i + 1}. ${esc(o)} — reja: <b>${goal || 'yo‘q'}</b> (ovoz: ${v}${goal ? `, ${pct(v, goal)}%` : ''})`;
  });
  return (
    `🎯 <b>So‘rovnoma #${poll.id} rejasi</b>\n\n${lines.join('\n')}\n\n` +
    'Yangi rejani yuboring:\n' +
    '• hammasiga bir xil: <code>130</code>\n' +
    `• har biriga alohida: ${n} ta son, har biri yangi qatordan\n` +
    '• faqat bitta yoki bir nechta variantga: <code>2=150</code> yoki <code>2=150, 5=200</code>\n' +
    '• rejani olib tashlash: <code>0</code>\n\n' +
    `Ranglar: ${planLegend()}\n` +
    'Bekor qilish: /cancel'
  );
}

async function openReja(ctx, id) {
  const uid = ctx.user.id;
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  await saveState(uid, { step: 'edit_targets', pollId: poll.id });
  return respond(ctx, rejaPrompt(poll, await getCounts(poll.id)));
}

// ───────────────────────── /tahrir — variantlarni tahrirlash ─────────────────────────

function editPrompt(poll) {
  const lines = poll.options.map((o, i) => `${i + 1}. ${esc(o)}`);
  return (
    `✏️ <b>So‘rovnoma #${poll.id} variantlari</b>\n\n${lines.join('\n')}\n\n` +
    'O‘zgartirishni yuboring (bir nechtasini har birini yangi qatordan):\n' +
    '• nomini o‘zgartirish: <code>3=Yangi nom</code>\n' +
    '• yangi variant qo‘shish: <code>+Yangi variant</code>\n\n' +
    `Ko‘pi bilan ${MAX_OPTIONS} ta variant, har biri ${MAX_OPTION_LEN} belgigacha.\n` +
    'Kanal postidagi tugmalar avtomatik yangilanadi. Bekor qilish: /cancel'
  );
}

// Qatorlar: "3=Yangi nom" yoki "+Yangi variant". Xato bo‘lsa — hech narsa o‘zgarmaydi
function parseOptionEdits(poll, text) {
  const options = [...poll.options];
  const changes = [];
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return { error: 'Hech narsa yuborilmadi.' };
  for (const line of lines) {
    let mm = /^(\d+)\s*[=:]\s*(.+)$/.exec(line);
    if (mm) {
      const i = Number(mm[1]) - 1;
      const name = mm[2].trim();
      if (i < 0 || i >= poll.options.length) {
        return { error: `«${esc(line)}» — variant raqami 1 dan ${poll.options.length} gacha bo‘lishi kerak.` };
      }
      if (name.length > MAX_OPTION_LEN) return { error: `«${esc(name)}» — nom ${MAX_OPTION_LEN} belgidan uzun.` };
      changes.push(`✏️ ${i + 1}. ${esc(options[i])} → <b>${esc(name)}</b>`);
      options[i] = name;
      continue;
    }
    mm = /^\+\s*(.+)$/.exec(line);
    if (mm) {
      const name = mm[1].trim();
      if (name.length > MAX_OPTION_LEN) return { error: `«${esc(name)}» — nom ${MAX_OPTION_LEN} belgidan uzun.` };
      if (options.length >= MAX_OPTIONS) return { error: `Ko‘pi bilan ${MAX_OPTIONS} ta variant bo‘lishi mumkin.` };
      options.push(name);
      changes.push(`➕ ${options.length}. <b>${esc(name)}</b>`);
      continue;
    }
    return {
      error: `«${esc(line)}» — tushunarsiz qator. Namuna: <code>3=Yangi nom</code> yoki <code>+Yangi variant</code>`,
    };
  }
  return { options, changes };
}

async function saveOptionEdits(uid, poll, text) {
  const { options, changes, error } = parseOptionEdits(poll, text);
  if (error) return send(uid, `❗️ ${error}\n\n` + editPrompt(poll));
  const added = options.length - poll.options.length;
  // Yangi variantlarga reja: hammaning rejasi bir xil bo‘lsa — o‘sha son, aks holda 0 (keyin /reja bilan kiritiladi)
  if (hasPlan(poll) && added > 0) {
    const same = poll.targets.every((t) => Number(t) === Number(poll.targets[0]));
    poll.targets = [...poll.targets, ...Array(added).fill(same ? Number(poll.targets[0]) : 0)];
  }
  // Ma’lumotlar bazasidagi eng yangi holatni olib, faqat variantlarni yangilaymiz
  const fresh = (await db().get(pollKey(poll.id))) || poll;
  fresh.options = options;
  if (poll.targets) fresh.targets = poll.targets;
  await db().set(pollKey(poll.id), fresh);
  await db().del(stateKey(uid));
  const ok = await refreshPost(fresh);
  return send(
    uid,
    `✅ Variantlar saqlandi:\n${changes.join('\n')}\n\n` +
      (ok ? '📢 Kanal postidagi tugmalar yangilandi.' : '⏳ Kanal posti bir daqiqa ichida avtomatik yangilanadi.') +
      (added > 0 && hasPlan(fresh) && !fresh.targets.slice(-added).some((t) => t > 0)
        ? `\n\n🎯 Yangi variantlar uchun rejani kiriting: /reja ${fresh.id}`
        : ''),
    { reply_markup: { inline_keyboard: [[{ text: '✏️ Yana tahrirlash', callback_data: `edt:${fresh.id}` }]] } },
  );
}

async function openEdit(ctx, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  await saveState(ctx.user.id, { step: 'edit_options', pollId: poll.id });
  return respond(ctx, editPrompt(poll));
}

async function editCommand(m, text) {
  const ctx = { user: m.from };
  const mm = /^\/\S+\s+(\d+)\s*([\s\S]*)$/.exec(text);
  if (mm) {
    const id = Number(mm[1]);
    if (!mm[2].trim()) return openEdit(ctx, id);
    const poll = await db().get(pollKey(id));
    if (!poll) return send(m.from.id, '❗️ So‘rovnoma topilmadi.');
    return saveOptionEdits(m.from.id, poll, mm[2]);
  }
  const ids = await db().lrange('polls', 0, 19);
  const polls = [];
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (poll) polls.push(poll);
  }
  if (!polls.length) return send(m.from.id, 'Hali so‘rovnomalar yo‘q. Yangi yaratish: /new');
  const active = polls.filter((p) => !p.closed);
  if (active.length === 1) return openEdit(ctx, active[0].id);
  const kb = polls.map((p) => [
    {
      text: `#${p.id} ${p.closed ? '🔒' : '🟢'} ${(p.text || '').split('\n')[0].slice(0, 40)}`,
      callback_data: `edt:${p.id}`,
    },
  ]);
  return send(m.from.id, '✏️ Qaysi so‘rovnoma variantlarini tahrirlaymiz?', { reply_markup: { inline_keyboard: kb } });
}

async function rejaCommand(m, text) {
  const ctx = { user: m.from };
  const mm = /^\/\S+\s+(\d+)\s*([\s\S]*)$/.exec(text);
  if (mm) {
    const id = Number(mm[1]);
    if (!mm[2].trim()) return openReja(ctx, id);
    const poll = await db().get(pollKey(id));
    if (!poll) return send(m.from.id, '❗️ So‘rovnoma topilmadi.');
    return saveTargets(m.from.id, poll, mm[2]);
  }
  // ID ko‘rsatilmagan — faol so‘rovnomalardan tanlash
  const ids = await db().lrange('polls', 0, 49);
  const active = [];
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (poll && !poll.closed) active.push(poll);
  }
  if (!active.length) return send(m.from.id, 'Faol so‘rovnoma yo‘q. Yangi yaratish: /new');
  if (active.length === 1) return openReja(ctx, active[0].id);
  const kb = active
    .slice(0, 20)
    .map((p) => [{ text: `#${p.id} ${(p.text || '').split('\n')[0].slice(0, 40)}`, callback_data: `reja:${p.id}` }]);
  return send(m.from.id, '🎯 Qaysi so‘rovnoma rejasini kiritamiz?', { reply_markup: { inline_keyboard: kb } });
}

async function saveTargets(uid, poll, text) {
  const { targets, error } = applyTargetInput(poll, text);
  if (error) return send(uid, `❗️ ${error}\n\n` + rejaPrompt(poll, await getCounts(poll.id)));
  poll.targets = targets.some((t) => t > 0) ? targets : null;
  await db().set(pollKey(poll.id), poll);
  await db().del(stateKey(uid));
  await refreshPost(poll);
  await send(uid, poll.targets ? '✅ Reja saqlandi. Kanal postidagi ranglar yangilandi.' : '✅ Reja olib tashlandi.');
  return showResults({ user: { id: uid } }, poll.id);
}

// ───────────────────────── /audit — nakrutka auditi ─────────────────────────

async function auditData(id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return null;
  const voters = await votersOf(poll);
  const left = await leftOf(poll);
  const paperLog = (await db().lrange(paperLogKey(id), 0, -1)) || [];
  // Kanal a’zoligi tekshirilgan bo‘lsa — a’zo bo‘lmaganlar ham belgi sifatida qo‘shiladi
  const notMember = new Map();
  const checked = [];
  for (const ch of Object.keys((await db().hgetall(memMetaKey(id))) || {})) {
    const res = (await db().hgetall(memKey(id, ch))) || {};
    checked.push(ch);
    for (const [uid, r] of Object.entries(res)) {
      if (r && r.s !== 'in') notMember.set(uid, [...(notMember.get(uid) || []), ch]);
    }
  }
  // Profil rasmi tekshirilgan bo‘lsa
  const prof = (await db().hgetall(profKey(id))) || {};
  const photo = new Map();
  const noPhoto = new Set();
  for (const [uid, r] of Object.entries(prof)) {
    if (r?.ph === 1) photo.set(uid, true);
    else if (r?.ph === 0) {
      photo.set(uid, false);
      noPhoto.add(uid);
    }
  }
  const a = analyzePoll(poll, voters, left, paperLog, notMember, noPhoto);
  const spikes = findSpikes(voters, poll.options.length);
  // Ommaviy qayta tiklanishlar (kanalga qaytganlar): post’dagi son birdan oshadi, lekin bu yangi ovoz emas
  const rmap = new Map();
  for (const e of left) {
    if (e.type !== 'restore' || !e.t) continue;
    const h = Math.floor(e.t / 3600e3) * 3600e3;
    const k = `${h}:${e.o}`;
    rmap.set(k, (rmap.get(k) || 0) + 1);
  }
  const restores = [...rmap.entries()]
    .map(([k, c]) => ({ h: Number(k.split(':')[0]), o: Number(k.split(':')[1]), c }))
    .filter((x) => x.c >= 10)
    .sort((a, b) => b.c - a.c);
  return { poll, checked, voters, photo, profN: Object.keys(prof).length, spikes, restores, a };
}

// ── profil rasmi tekshiruvi ──
const profKey = (id) => `poll:${id}:prof`; // uid → { ph: 1 | 0 | -1 (topilmadi), t }

async function profileCheck(q, id, opt = null) {
  const ctx = { user: q.from, cbq: q };
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  if (!(await db().set(`proflock:${id}`, 1, { nx: true, ex: 60 }))) return answer(q, '⏳ Tekshiruv davom etmoqda, biroz kuting.', true);
  await answer(q, '🖼 Tekshirilmoqda…').catch(() => {});
  const started = Date.now();
  let rest = 0;
  try {
    const prev = (await db().hgetall(profKey(id))) || {};
    let voters = (await votersOf(poll)).filter((v) => !prev[v.id]);
    if (opt !== null) voters = voters.filter((v) => v.o === opt);
    const upd = {};
    const one = async (v) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await tg('getUserProfilePhotos', { user_id: Number(v.id), limit: 1 });
          upd[v.id] = { ph: r.total_count > 0 ? 1 : 0, t: Date.now() };
          return;
        } catch (e) {
          if (e.code === 429 && attempt === 0) {
            await sleep(Math.min(10, e.retryAfter || 3) * 1000);
            continue;
          }
          if (e.code === 400) upd[v.id] = { ph: -1, t: Date.now() };
          return;
        }
      }
    };
    let i = 0;
    for (; i < voters.length && Date.now() - started < REMIND_BUDGET; i += 15) {
      await Promise.all(voters.slice(i, i + 15).map((v) => one(v).catch(() => {})));
      if (Object.keys(upd).length >= 200) {
        await db().hset(profKey(id), { ...upd });
        for (const k of Object.keys(upd)) delete upd[k];
      }
    }
    if (Object.keys(upd).length) await db().hset(profKey(id), upd);
    rest = Math.max(0, voters.length - i);
  } finally {
    await db().del(`proflock:${id}`);
  }
  const v = await auditView(id);
  const note = rest
    ? `🖼 Profil rasmi: yana <b>${rest}</b> kishi tekshirilmadi — «🖼 Profil rasmlarini tekshirish» ni yana bosing.\n\n`
    : '🖼 Profil rasmlari tekshirildi.\n\n';
  return respond(ctx, note + v.text, v.markup);
}

const optName = (poll, o) => `${o + 1}. ${esc(String(poll.options[o] ?? '?').slice(0, 30))}`;
const hm = (t) => fmtDate(t).split(' ')[1] || fmtDate(t);

async function auditView(id) {
  const d = await auditData(id);
  if (!d) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { poll, a } = d;
  const out = [`🔎 <b>Nakrutka auditi — So‘rovnoma #${id}</b>`, `<i>${esc(pollTitle(poll).slice(0, 60))}</i>`, ''];
  if (!a.total) {
    out.push('Hali bot orqali ovoz yo‘q.');
    return { text: out.join('\n') };
  }
  const susTotal = a.suspects.length;
  out.push(
    `Tekshirildi: <b>${a.total}</b> ta ovoz · shubhali: <b>${susTotal}</b> (${pct(susTotal, a.total)}%)`,
    '',
    '<b>Variantlar bo‘yicha</b> (shubhali / jami):',
  );
  const rows = [...a.options].filter((r) => r.total || r.paper).sort((x, y) => y.sus - x.sus || y.total - x.total);
  for (const r of rows) {
    let mark = riskMark(r.share, r.sus);
    const nm = r.total ? r.notmember / r.total : 0;
    if (nm >= 0.3 && r.notmember >= 5) mark = '🔴';
    else if (mark === '🟢' && (r.paperHeavy || r.quick >= 5 || (nm >= 0.1 && r.notmember >= 3))) mark = '🟡';
    let line = `${mark} ${optName(poll, r.o)} — <b>${r.sus}</b>/${r.total}`;
    if (r.total) line += ` (${Math.round(r.share * 100)}%)`;
    const det = [];
    if (r.cluster) det.push(`🧬${r.cluster}`);
    if (r.burst) det.push(`🌊${r.burst}`);
    if (r.namedup) det.push(`👥${r.namedup}`);
    if (r.quick) det.push(`🏃${r.quick}`);
    if (r.notmember) det.push(`📢${r.notmember}`);
    if (r.paperHeavy) det.push(`📝${r.paper}!`);
    if (det.length) line += ' · ' + det.join(' ');
    out.push(line);
  }
  out.push(
    '',
    '🧬 bir vaqtda ochilgan akkauntlar · 🌊 to‘lqin bo‘lib kelgan ovoz · 👥 bir xil ism · ' +
      '🏃 ovoz berib tez chiqib ketgan · 📢 tekshirilgan kanalga a’zo emas · 📝! qog‘oz ovozi bot orqalidan ko‘p',
  );
  out.push(
    d.checked.length
      ? `📢 A’zolik tekshirilgan: ${d.checked.map((c) => esc(c)).join(', ')}`
      : '📢 Kanal a’zoligi hali tekshirilmagan — «📢 Kanal a’zoligini tekshirish» tugmasini bosing.',
  );

  if (d.spikes.length) {
    out.push('', '<b>📈 Sakrashlar</b> (bir soatda odatdagidan keskin ko‘p ovoz):');
    d.spikes.slice(0, 5).forEach((x, k) => {
      out.push(
        `${k + 1}) ${fmtDate(x.from)}–${hm(x.toEnd)} — ${optName(poll, x.o)}: <b>+${x.count}</b> ` +
          `(eng ko‘pi soatiga ${x.peak}, odatda ~${Math.round(x.base)})`,
      );
    });
  }
  if (d.restores.length) {
    out.push('', '<b>♻️ Ommaviy qayta tiklanishlar</b> (kanalga qaytganlar — yangi ovoz emas, lekin post’dagi son oshadi):');
    for (const x of d.restores.slice(0, 3)) out.push(`• ${fmtDate(x.h)}–${hm(x.h + 3600e3)} — ${optName(poll, x.o)}: <b>${x.c}</b> ta ovoz tiklandi`);
  }
  if (a.bursts.length) {
    out.push('', '<b>🌊 To‘lqinlar</b> (10 daqiqada bitta variantga ko‘p ovoz):');
    for (const b of a.bursts.slice(0, 5)) {
      out.push(`• ${fmtDate(b.from)}–${hm(b.to)} — ${optName(poll, b.o)}: <b>${b.count}</b> ta (shu paytdagi ${b.all} ta ovozdan)`);
    }
  }
  if (a.clusters.length) {
    out.push('', '<b>🧬 Bir vaqtda ochilgan akkauntlar guruhlari</b> (ID lar ketma-ket):');
    for (const c of a.clusters.slice(0, 5)) {
      out.push(`• ${optName(poll, c.o)}: <b>${c.ids.length}</b> ta (ID ${c.ids[0]} … ${c.ids[c.ids.length - 1]})`);
    }
  }
  if (a.dupNames.length) {
    out.push('', '<b>👥 Bir xil ismlar</b>:');
    for (const x of a.dupNames.slice(0, 5)) out.push(`• ${optName(poll, x.o)}: «${esc(x.name.slice(0, 30))}» — ${x.ids.length} marta`);
  }
  const nmRows = a.options.filter((r) => r.notmember && r.total).sort((x, y) => y.notmember / y.total - x.notmember / x.total);
  if (nmRows.length && d.checked.length) {
    out.push('', `<b>📢 Kanalga a’zo bo‘lmaganlar ulushi</b> (${d.checked.map((c) => esc(c)).join(', ')}):`);
    for (const r of nmRows.slice(0, 5)) out.push(`• ${optName(poll, r.o)}: <b>${r.notmember}</b>/${r.total} (${pct(r.notmember, r.total)}%)`);
  }
  if (a.quick.length) out.push('', `🏃 Ovoz berib 1 soat ichida kanaldan chiqib ketganlar: <b>${a.quick.length}</b> (ovozlari ayirilgan)`);
  if (a.paperNotes.length) {
    out.push('', '<b>📝 Qog‘oz ovozlar — e’tibor bering</b>:');
    for (const x of a.paperNotes.slice(0, 5)) {
      out.push(
        `• ${fmtDate(x.t)} — ${esc(x.name)}: ${optName(poll, x.o)} ${x.from} → ${x.to}` + (x.late ? ' ⏰ muddat tugagandan keyin' : ''),
      );
    }
  }
  out.push(
    '',
    d.profN
      ? `🖼 Profil rasmi tekshirilgan: ${d.profN} kishi`
      : '🖼 Profil rasmi hali tekshirilmagan — «🖼 Profil rasmlarini tekshirish» ni bosing.',
  );
  const clean = !a.bursts.length && !a.clusters.length && !a.dupNames.length && !susTotal && !d.spikes.length;
  out.push(
    '',
    clean
      ? '✅ <b>Jiddiy nakrutka belgilari topilmadi.</b>'
      : '⚠️ Bu belgilar <b>shubha</b>, isbot emas: masalan, guruh bo‘lib birga ovoz berish ham to‘lqin beradi. ' +
          'Shubhali ro‘yxatni ko‘rib, kerak bo‘lsa odamlarni tekshiring.',
    `\n🕒 ${timeNow()}`,
  );
  let text = out.join('\n');
  if (text.length > 4000) text = text.slice(0, 3990) + '…';
  const kb = [];
  if (susTotal) kb.push([{ text: `🚩 Shubhali ovozlar (${susTotal})`, callback_data: `aus:${id}:0` }]);
  d.spikes.slice(0, 3).forEach((x, k) => {
    kb.push([{ text: `🔬 ${k + 1}-sakrash tahlili: ${String(poll.options[x.o]).slice(0, 22)} +${x.count}`, callback_data: `auk:${id}:${k}` }]);
  });
  kb.push([{ text: '📈 Ovozlar dinamikasi', callback_data: `aut:${id}` }]);
  kb.push([{ text: '🖼 Profil rasmlarini tekshirish', callback_data: `apf:${id}` }]);
  kb.push([{ text: '📢 Kanal a’zoligini tekshirish', callback_data: `mcp:${id}` }]);
  kb.push([{ text: '📄 To‘liq hisobot (CSV)', callback_data: `auc:${id}` }]);
  kb.push([
    { text: '🔄 Yangilash', callback_data: `au:${id}` },
    { text: '📊 Natijalar', callback_data: `res:${id}` },
  ]);
  return { text, markup: { inline_keyboard: kb } };
}

const flagText = (fl) => fl.map((f) => FLAGS[f]?.t || f).join('; ');

const BARS = '▁▂▃▄▅▆▇█';
const barOf = (c, max) => (c ? '█'.repeat(Math.max(1, Math.round((c / max) * 12))) : '');

// Ovozlar dinamikasi: kunlar bo‘yicha jami + variant tanlash
async function dynamicsView(id) {
  const d = await auditData(id);
  if (!d) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { poll, voters, spikes } = d;
  const n = poll.options.length;
  const days = new Map();
  for (const v of voters) {
    if (!v.t) continue;
    const day = fmtDate(v.t).split(' ')[0];
    if (!days.has(day)) days.set(day, Array(n).fill(0));
    days.get(day)[v.o]++;
  }
  const totals = poll.options.map((_, o) => voters.filter((v) => v.o === o).length);
  const top = totals
    .map((c, o) => ({ c, o }))
    .sort((a, b) => b.c - a.c)
    .slice(0, 3)
    .filter((x) => x.c);
  const lines = [...days.entries()].map(([day, row]) => {
    const all = row.reduce((a, b) => a + b, 0);
    return `<b>${day}</b> — jami ${all}: ` + top.map((x) => `${x.o + 1}-v. ${row[x.o]}`).join(' · ');
  });
  const kb = [];
  const order = totals
    .map((c, o) => ({ c, o }))
    .filter((x) => x.c)
    .sort((a, b) => b.c - a.c)
    .slice(0, 12);
  for (let i = 0; i < order.length; i += 2) {
    kb.push(order.slice(i, i + 2).map((x) => ({ text: `📈 ${x.o + 1}. ${String(poll.options[x.o]).slice(0, 16)} (${x.c})`, callback_data: `auo:${id}:${x.o}` })));
  }
  kb.push([{ text: '⬅️ Auditga qaytish', callback_data: `au:${id}` }]);
  const sp = spikes.slice(0, 8).map(
    (x, k) => `${k + 1}) ${fmtDate(x.from)}–${hm(x.toEnd)} — ${optName(poll, x.o)}: <b>+${x.count}</b> (odatda soatiga ~${Math.round(x.base)})`,
  );
  let text =
    `📈 <b>Ovozlar dinamikasi — So‘rovnoma #${id}</b>\n<i>kunlar bo‘yicha, eng ko‘p ovozli 3 variant</i>\n\n` +
    (lines.join('\n') || 'Vaqti ma’lum ovoz yo‘q.') +
    '\n\n' +
    (sp.length ? '<b>📈 Sakrashlar:</b>\n' + sp.join('\n') : '✅ Keskin sakrash topilmadi.') +
    '\n\nVariant bo‘yicha soatma-soat grafik — tugmani bosing.';
  if (text.length > 4000) text = text.slice(0, 3990) + '…';
  return { text, markup: { inline_keyboard: kb } };
}

// Bitta variant: soatma-soat (oxirgi 40 ta ovozli soat), sakrash soatlari 🔺
async function optionTimeline(id, o) {
  const d = await auditData(id);
  if (!d) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { poll, voters, spikes } = d;
  const hrs = hourly(voters, poll.options.length);
  const keys = [...hrs.keys()].filter((h) => hrs.get(h)[o] > 0).sort((a, b) => a - b);
  const shown = keys.slice(-40);
  const max = Math.max(1, ...shown.map((h) => hrs.get(h)[o]));
  const hot = (h) => spikes.some((x) => x.o === o && h >= x.from && h <= x.to);
  let run = voters.filter((v) => v.o === o && v.t && v.t < (shown[0] ?? Infinity)).length;
  const lines = shown.map((h) => {
    const c = hrs.get(h)[o];
    run += c;
    return `<code>${fmtDate(h).slice(0, 13)}</code> ${barOf(c, max)} <b>${c}</b> → ${run}${hot(h) ? ' 🔺' : ''}`;
  });
  const total = voters.filter((v) => v.o === o).length;
  let text =
    `📈 <b>${optName(poll, o)}</b> — soatma-soat\nJami (bot orqali, hisobdagi): <b>${total}</b>` +
    (keys.length > 40 ? ` · oxirgi 40 soat ko‘rsatilgan` : '') +
    '\n<i>soat · ovoz · jami</i>\n\n' +
    (lines.join('\n') || 'Ovoz yo‘q.') +
    '\n\n🔺 — sakrash (odatdagidan keskin ko‘p)';
  if (text.length > 4000) text = text.slice(0, 3990) + '…';
  const kb = [];
  const ks = d.spikes.map((x, k) => ({ x, k })).filter(({ x }) => x.o === o).slice(0, 3);
  for (const { x, k } of ks) kb.push([{ text: `🔬 Sakrash tahlili: ${fmtDate(x.from)} +${x.count}`, callback_data: `auk:${id}:${k}` }]);
  kb.push([
    { text: '⬅️ Dinamika', callback_data: `aut:${id}` },
    { text: '⬅️ Audit', callback_data: `au:${id}` },
  ]);
  return { text, markup: { inline_keyboard: kb } };
}

function spikeGroup(d, k) {
  const x = d.spikes[k];
  if (!x) return null;
  const inSpike = (v) => v.o === x.o && v.t >= x.from && v.t < x.toEnd;
  return { x, group: d.voters.filter(inSpike), ref: d.voters.filter((v) => !inSpike(v)) };
}

async function spikeView(id, k) {
  const d = await auditData(id);
  if (!d) return { text: '❗️ So‘rovnoma topilmadi.' };
  const sg = spikeGroup(d, k);
  if (!sg) return { text: '❗️ Sakrash topilmadi (ma’lumot o‘zgargan bo‘lishi mumkin).', markup: { inline_keyboard: [[{ text: '⬅️ Audit', callback_data: `au:${id}` }]] } };
  const { poll } = d;
  const { x, group, ref } = sg;
  const flagsOf = new Map(d.a.scored.map((v) => [String(v.id), v.flags]));
  // Variantning qancha qismi sakrashlarda kelgan
  const optSpikes = d.spikes.filter((s) => s.o === x.o);
  const optTotal = d.voters.filter((v) => v.o === x.o).length;
  const inSpikes = d.voters.filter((v) => v.o === x.o && optSpikes.some((s) => v.t >= s.from && v.t < s.toEnd)).length;
  const share = optTotal ? inSpikes / optTotal : 0;
  const c = compareGroup(group, ref, { flagsOf, photo: d.photo, allIds: d.voters.map((v) => Number(v.id)) });
  const row = (label, g, r) => `• ${label}: <b>${g}</b> · boshqalarda ${r}`;
  const P = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
  const lines = [
    row('yangi ochilgan akkauntlar (ID bo‘yicha eng yuqori 20%)', P(c.g.newest), P(c.r.newest)),
    row('username yo‘q', P(c.g.nouser), P(c.r.nouser)),
    row('profil rasmi yo‘q', c.g.photoChecked ? `${P(c.g.nophoto)} (${c.g.photoChecked} tekshirilgan)` : 'tekshirilmagan', P(c.r.nophoto)),
    row('ID lari ketma-ket (bir vaqtda ochilgan)', P(c.g.cluster), P(c.r.cluster)),
    row('bir xil ism', P(c.g.namedup), P(c.r.namedup)),
    row('tunda (01–06)', P(c.g.night), P(c.r.night)),
    `• eng zich daqiqada: <b>${c.g.perMin}</b> ta ovoz`,
    row('tasodifiy (avtomatik) username', P(c.g.randUser), P(c.r.randUser)),
    `• Vyetnamcha ism/username: <b>${c.g.foreign}</b> ta · boshqalarda ${c.r.foreign} ta`,
    `• ovozlar oralig‘i (CV): <b>${c.g.cv === null ? '—' : c.g.cv.toFixed(2)}</b> · odamlarda odatda ~1, robotda 0.5 dan past`,
    `• ID mediana: <b>${Math.round(c.g.medianId).toLocaleString('ru')}</b> · boshqalarda ${Math.round(c.r.medianId).toLocaleString('ru')}`,
  ];
  if (c.g.lc) {
    const lcs = Object.entries(c.g.lc)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([l, n]) => `${esc(l)} ${n}`)
      .join(', ');
    lines.push(`• Telegram tili: ${lcs}`);
  }
  if (c.g.premium !== null) lines.push(row('Premium', P(c.g.premium), P(c.r.premium)));
  const VERDICT = {
    high: '🔴 <b>Kuchli nakrutka belgilari.</b> Sakrash ovozlari boshqa ovozlardan bir nechta jihatdan keskin farq qiladi.',
    mid: '🟠 <b>Jiddiy shubha.</b> Ikki jihatdan keskin farq bor — ro‘yxatni ko‘zdan kechiring.',
    low: '🟡 <b>Kuchsiz shubha.</b> Faqat bitta farq bor — tabiiy bo‘lishi ham mumkin.',
    none: '🟢 <b>Sakrash ovozlari boshqa ovozlardan farq qilmaydi.</b> Ehtimol tabiiy: masalan, havola katta guruhga tarqatilgan.',
  };
  const sample = group
    .slice()
    .sort((a, b) => a.t - b.t)
    .slice(0, 12)
    .map((v) => `${hm(v.t)} ${v.u ? '@' + esc(v.u) : esc(v.n || 'ID ' + v.id)} · <code>${v.id}</code>`);
  let text =
    `🔬 <b>Sakrash tahlili — So‘rovnoma #${id}</b>\n${optName(poll, x.o)}\n` +
    `🕒 ${fmtDate(x.from)}–${hm(x.toEnd)} · <b>+${group.length}</b> ovoz (odatda soatiga ~${Math.round(x.base)})\n\n` +
    `<b>Sakrashdagi ${group.length} ta ovoz va qolgan ${ref.length} ta ovoz:</b>\n${lines.join('\n')}\n\n` +
    VERDICT[c.level] +
    (c.ev.length ? '\n<b>Dalillar:</b>\n' + c.ev.map((e) => '— ' + esc(e)).join('\n') : '') +
    (c.notes.length ? '\n<b>Kuzatuv:</b>\n' + c.notes.map((e) => '— ' + esc(e)).join('\n') : '') +
    (share >= 0.5
      ? `\n\n📊 ${optName(poll, x.o)}: ${optTotal} ta ovozdan <b>${inSpikes}</b> tasi (${pct(inSpikes, optTotal)}%) ` +
        `${optSpikes.length} ta sakrashda (jami ${optSpikes.length} soat) kelgan.`
      : '') +
    (!c.g.photoChecked ? '\n\n💡 Aniqroq xulosa uchun «🖼 Profil rasmlarini tekshirish» ni bosing.' : '') +
    `\n\n<b>Birinchi ovozlar:</b>\n${sample.join('\n')}` +
    '\n\n<i>Eslatma: ovoz sotadigan xizmatlar haqiqiy akkauntlardan foydalansa, ular tabiiy ovozdan farq qilmasligi mumkin. ' +
    'Hech bir belgi alohida isbot emas.</i>';
  if (text.length > 4000) text = text.slice(0, 3990) + '…';
  return {
    text,
    markup: {
      inline_keyboard: [
        [{ text: `📄 Sakrash ovozlari ro‘yxati (CSV, ${group.length})`, callback_data: `aukc:${id}:${k}` }],
        [{ text: '🖼 Profil rasmlarini tekshirish', callback_data: `apf:${id}` }],
        [
          { text: `📈 Grafik`, callback_data: `auo:${id}:${x.o}` },
          { text: '⬅️ Audit', callback_data: `au:${id}` },
        ],
      ],
    },
  };
}

async function sendSpikeCsv(uid, id, k) {
  const d = await auditData(id);
  const sg = d && spikeGroup(d, k);
  if (!sg) return send(uid, '❗️ Sakrash topilmadi.');
  const flagsOf = new Map(d.a.scored.map((v) => [String(v.id), v]));
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const PH = { true: 'bor', false: 'yo‘q' };
  const rows = [['ID', 'Ism', 'Username', 'Ovoz vaqti', 'Profil rasmi', 'Til', 'Premium', 'Ball', 'Belgilar']];
  for (const v of sg.group.sort((a, b) => a.t - b.t)) {
    const s = flagsOf.get(String(v.id));
    rows.push([
      v.id,
      v.n || '',
      v.u ? '@' + v.u : '',
      v.t ? fmtDate(v.t) : '',
      d.photo.has(String(v.id)) ? PH[d.photo.get(String(v.id))] : '',
      v.lc || '',
      v.pr === undefined ? '' : v.pr ? 'ha' : 'yo‘q',
      s?.score ?? '',
      s ? flagText(s.flags) : '',
    ]);
  }
  const csv = '\ufeff' + rows.map((r) => r.map(cell).join(';')).join('\r\n');
  return tgUpload(
    'sendDocument',
    {
      chat_id: uid,
      caption: `📄 So‘rovnoma #${id} — ${sg.x.o + 1}-variant sakrashi ${fmtDate(sg.x.from)} (${sg.group.length} ta ovoz)`,
    },
    'document',
    `sorovnoma_${id}_sakrash_${k + 1}.csv`,
    csv,
  );
}

async function auditSuspectsView(id, page = 0) {
  const d = await auditData(id);
  if (!d) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { poll, a } = d;
  const per = 15;
  const pages = Math.max(1, Math.ceil(a.suspects.length / per));
  page = Math.min(Math.max(0, page), pages - 1);
  const lines = a.suspects.slice(page * per, page * per + per).map((v, i) => {
    const who = v.u ? `@${esc(v.u)}` : `<a href="tg://user?id=${v.id}">${esc(v.n || 'ID ' + v.id)}</a>`;
    return (
      `${page * per + i + 1}. ${who} · <code>${v.id}</code> · ${esc(v.n || '')}\n` +
      `   → ${optName(poll, v.o)} · ${v.t ? fmtDate(v.t) : '—'} · ball <b>${v.score}</b>\n` +
      `   <i>${esc(flagText(v.flags))}</i>`
    );
  });
  const kb = [...pager(`aus:${id}`, page, pages), [{ text: '⬅️ Auditga qaytish', callback_data: `au:${id}` }]];
  return {
    text:
      `🚩 <b>Shubhali ovozlar — So‘rovnoma #${id}</b> (ball ≥ ${AUDIT.suspectScore})\n\n` +
      (lines.join('\n\n') || 'Yo‘q.'),
    markup: { inline_keyboard: kb },
  };
}

async function sendAuditCsv(uid, id) {
  const d = await auditData(id);
  if (!d) return send(uid, '❗️ So‘rovnoma topilmadi.');
  const { poll, a } = d;
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['ID', 'Ism', 'Username', 'Variant', 'Ovoz vaqti', 'Ball', 'Shubhali', 'Belgilar']];
  for (const v of [...a.scored].sort((x, y) => y.score - x.score)) {
    rows.push([
      v.id,
      v.n || '',
      v.u ? '@' + v.u : '',
      `${v.o + 1}. ${poll.options[v.o] ?? ''}`,
      v.t ? fmtDate(v.t) : '',
      v.score,
      v.score >= AUDIT.suspectScore ? 'ha' : '',
      flagText(v.flags),
    ]);
  }
  const csv = '\ufeff' + rows.map((r) => r.map(cell).join(';')).join('\r\n');
  return tgUpload(
    'sendDocument',
    { chat_id: uid, caption: `📄 So‘rovnoma #${id} — nakrutka auditi (${a.total} ta ovoz, shubhali: ${a.suspects.length})` },
    'document',
    `sorovnoma_${id}_audit.csv`,
    csv,
  );
}

async function auditCommand(m, args) {
  const ctx = { user: m.from };
  const id = Number(args[0]);
  if (id) {
    const v = await auditView(id);
    return respond(ctx, v.text, v.markup);
  }
  const polls = [];
  for (const pid of await db().lrange('polls', 0, 19)) {
    const p = await db().get(pollKey(pid));
    if (p) polls.push(p);
  }
  if (!polls.length) return send(m.from.id, 'Hali so‘rovnomalar yo‘q.');
  if (polls.length === 1) {
    const v = await auditView(polls[0].id);
    return respond(ctx, v.text, v.markup);
  }
  const kb = polls.map((p) => [{ text: `#${p.id} ${p.closed ? '🔒' : '🟢'} ${pollTitle(p).slice(0, 40)}`, callback_data: `au:${p.id}` }]);
  return send(m.from.id, '🔎 Qaysi so‘rovnomani audit qilamiz?', { reply_markup: { inline_keyboard: kb } });
}

// ───────────────────────── ovoz berganlarning kanal a’zoligi ─────────────────────────

// Natija: uid → { s: 'in' | 'left' | 'kicked' | 'none', t }
const memKey = (id, ch) => `poll:${id}:mem:${String(ch).toLowerCase()}`;
const memMetaKey = (id) => `poll:${id}:memmeta`; // ch → { t, by }
const MEM_FRESH = 6 * 3600e3; // 6 soat ichida tekshirilgan — qayta so‘ralmaydi
// callback: «mcs:ID:@kanal[:sahifa]» — kanal nomida «:» bo‘lmaydi
const splitCb = (data) => data.split(':');

async function memberPicker(ctx, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  const meta = (await db().hgetall(memMetaKey(id))) || {};
  const list = [];
  for (const c of [...(await pollChannels(poll)), ...Object.keys(meta)]) if (!list.some((x) => sameCh(x, c))) list.push(c);
  const kb = [];
  for (const c of list.slice(0, 8)) {
    const done = Object.keys(meta).find((x) => sameCh(x, c));
    kb.push([
      { text: `${done ? '📊' : '🔎'} ${(await chLabel(c)).slice(0, 40)}`, callback_data: done ? `mcv:${id}:${done}` : `mcs:${id}:${c}` },
    ]);
  }
  kb.push([{ text: '➕ Boshqa kanal', callback_data: `mct:${id}` }]);
  kb.push([{ text: '⬅️ Auditga qaytish', callback_data: `au:${id}` }]);
  return respond(
    ctx,
    `📢 <b>So‘rovnoma #${id} — kanal a’zoligi</b>\n\n` +
      'Har bir variantga ovoz berganlar hozir tanlangan kanalga a’zomi yoki yo‘qligi tekshiriladi ' +
      '(faqat hisobdagi, faol ovozlar).\n\n📊 — avval tekshirilgan (natijani ko‘rish), 🔎 — tekshirish.',
    { inline_keyboard: kb },
  );
}

async function memberCheck(ctx, id, ch) {
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  const res = await resolveChannel(ch);
  if (res.err) return respond(ctx, '❗️ ' + res.err);
  ch = res.ch;
  if (!(await db().set(`memlock:${id}`, 1, { nx: true, ex: 60 }))) {
    if (ctx.cbq) return answer(ctx.cbq, '⏳ Tekshiruv davom etmoqda, biroz kuting.', true);
    return send(ctx.user.id, '⏳ Tekshiruv davom etmoqda, biroz kuting.');
  }
  if (ctx.cbq) await answer(ctx.cbq, '🔎 Tekshirilmoqda…').catch(() => {});
  const started = Date.now();
  let left = 0;
  try {
    const voters = await votersOf(poll);
    const prev = (await db().hgetall(memKey(id, ch))) || {};
    const todo = voters.filter((v) => !prev[v.id] || Date.now() - (prev[v.id].t || 0) > MEM_FRESH);
    const upd = {};
    const one = async (v) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const m = await tg('getChatMember', { chat_id: ch, user_id: Number(v.id) });
          upd[v.id] = { s: isMember(m) ? 'in' : m.status === 'kicked' ? 'kicked' : 'left', t: Date.now() };
          return;
        } catch (e) {
          if (e.code === 429 && attempt === 0) {
            await sleep(Math.min(10, e.retryAfter || 3) * 1000);
            continue;
          }
          // 400: foydalanuvchi topilmadi — kanalda yo‘q (yoki akkaunt o‘chirilgan)
          if (e.code === 400) upd[v.id] = { s: 'none', t: Date.now() };
          return;
        }
      }
    };
    let i = 0;
    for (; i < todo.length && Date.now() - started < REMIND_BUDGET; i += 15) {
      await Promise.all(todo.slice(i, i + 15).map((v) => one(v).catch(() => {})));
      if (Object.keys(upd).length >= 200) {
        await db().hset(memKey(id, ch), { ...upd });
        for (const k of Object.keys(upd)) delete upd[k];
      }
    }
    if (Object.keys(upd).length) await db().hset(memKey(id, ch), upd);
    left = Math.max(0, todo.length - i);
    await db().hset(memMetaKey(id), { [ch]: { t: Date.now(), by: ctx.user.id } });
  } finally {
    await db().del(`memlock:${id}`);
  }
  const v = await memberView(id, ch, left);
  if (ctx.cbq) return respond(ctx, v.text, v.markup);
  return send(ctx.user.id, v.text, { reply_markup: v.markup });
}

async function memberStats(poll, ch) {
  const voters = await votersOf(poll);
  const res = (await db().hgetall(memKey(poll.id, ch))) || {};
  const rows = poll.options.map(() => ({ total: 0, in: 0, out: 0, kicked: 0, unk: 0 }));
  const outList = [];
  for (const v of voters) {
    const r = rows[v.o];
    if (!r) continue;
    r.total++;
    const s = res[v.id]?.s;
    if (!s) r.unk++;
    else if (s === 'in') r.in++;
    else {
      r.out++;
      if (s === 'kicked') r.kicked++;
      outList.push({ ...v, s });
    }
  }
  return { voters, rows, outList };
}

async function memberView(id, ch, pending = 0) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { voters, rows, outList } = await memberStats(poll, ch);
  const required = (await pollChannels(poll)).some((c) => sameCh(c, ch));
  const lines = rows
    .map((r, o) => ({ ...r, o }))
    .filter((r) => r.total)
    .sort((a, b) => b.out / b.total - a.out / a.total)
    .map((r) => {
      const share = r.out / r.total;
      const mark = share >= 0.3 ? '🔴' : share >= 0.1 ? '🟡' : '🟢';
      return (
        `${mark} ${optName(poll, r.o)} — ✅ ${r.in} · ❌ <b>${r.out}</b> (${pct(r.out, r.total)}%)` +
        (r.unk ? ` · ⏳ ${r.unk}` : '') +
        ` / ${r.total}`
      );
    });
  const sum = rows.reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, unk: a.unk + r.unk }), { in: 0, out: 0, unk: 0 });
  const meta = ((await db().hgetall(memMetaKey(id))) || {})[ch];
  let text =
    `📢 <b>${esc(await chLabel(ch))}</b> — a’zolik\n<b>So‘rovnoma #${id}</b> · faol ovozlar: ${voters.length}\n\n` +
    (lines.join('\n') || 'Ovoz yo‘q.') +
    `\n\nJami: ✅ a’zo <b>${sum.in}</b> · ❌ a’zo emas <b>${sum.out}</b>` +
    (sum.unk ? ` · ⏳ tekshirilmagan ${sum.unk}` : '') +
    '\n\n' +
    (required
      ? 'ℹ️ Bu kanal shu so‘rovnoma uchun <b>majburiy</b>. A’zo bo‘lmay turib ovozi hisobda turganlar — bot chiqib ' +
        'ketishni sezmagan (masalan, bot o‘sha paytda admin bo‘lmagan) yoki shubhali akkauntlar.'
      : 'ℹ️ Bu kanal shu so‘rovnoma uchun majburiy emas — a’zo bo‘lmaslik o‘zi xato emas, lekin bir variantda ' +
        'a’zo bo‘lmaganlar ulushi boshqalardan keskin yuqori bo‘lsa — bu tashqaridan yig‘ilgan ovozlar belgisi.') +
    (meta?.t ? `\n🕒 Tekshirilgan: ${fmtDate(meta.t)}` : '');
  const kb = [];
  // Tekshirilmay qolganlar bo‘lsa (vaqt chegarasi yoki keyin qo‘shilgan ovozlar) — davom ettirish har doim mumkin
  const rest = pending || sum.unk;
  if (rest) {
    text += `\n\n⏳ Yana <b>${rest}</b> kishi tekshirilmagan — «Davom ettirish» ni bosing.`;
    kb.push([{ text: `▶️ Davom ettirish (${rest})`, callback_data: `mcs:${id}:${ch}` }]);
  }
  if (outList.length) kb.push([{ text: `❌ A’zo bo‘lmaganlar (${outList.length})`, callback_data: `mcl:${id}:${ch}:0` }]);
  kb.push([
    { text: '🔄 Qayta tekshirish', callback_data: `mcf:${id}:${ch}` },
    { text: '⬅️ Audit', callback_data: `au:${id}` },
  ]);
  return { text, markup: { inline_keyboard: kb } };
}

async function memberListView(id, ch, page = 0) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  const { outList } = await memberStats(poll, ch);
  outList.sort((a, b) => a.o - b.o || (b.t || 0) - (a.t || 0));
  const per = 20;
  const pages = Math.max(1, Math.ceil(outList.length / per));
  page = Math.min(Math.max(0, page), pages - 1);
  const ST = { left: 'chiqib ketgan / a’zo bo‘lmagan', kicked: 'chiqarib yuborilgan', none: 'kanalda topilmadi' };
  const lines = outList.slice(page * per, page * per + per).map((v, i) => {
    const who = v.u ? `@${esc(v.u)}` : `<a href="tg://user?id=${v.id}">${esc(v.n || 'ID ' + v.id)}</a>`;
    return `${page * per + i + 1}. ${who} · <code>${v.id}</code> → ${optName(poll, v.o)} · <i>${ST[v.s] || v.s}</i>`;
  });
  const kb = [...pager(`mcl:${id}:${ch}`, page, pages), [{ text: '⬅️ Orqaga', callback_data: `mcv:${id}:${ch}` }]];
  return {
    text: `❌ <b>${esc(ch)} ga a’zo bo‘lmagan ovoz berganlar</b> — So‘rovnoma #${id}\n\n${lines.join('\n') || 'Yo‘q.'}`,
    markup: { inline_keyboard: kb },
  };
}

// ───────────────────────── /qogoz — qog‘oz ovozlar ─────────────────────────

const MAX_PAPER = 1_000_000;

async function paperPrompt(poll, note = '') {
  const [online, paper] = await Promise.all([getOnline(poll.id), getPaper(poll.id)]);
  let sumO = 0,
    sumP = 0;
  const lines = poll.options.map((o, i) => {
    const a = Number(online[i] || 0),
      b = Number(paper[i] || 0);
    sumO += a;
    sumP += b;
    return `${i + 1}. ${esc(o)} — 📱 ${a} + 📝 <b>${b}</b> = <b>${a + b}</b>`;
  });
  return (
    (note ? note + '\n\n' : '') +
    `📝 <b>So‘rovnoma #${poll.id} — qog‘oz ovozlar</b>\n<i>${esc(pollTitle(poll).slice(0, 60))}</i>\n\n` +
    `${lines.join('\n')}\n\n` +
    `Jami: 📱 bot orqali ${sumO} + 📝 qog‘oz ${sumP} = <b>${sumO + sumP}</b>\n\n` +
    'Qog‘oz ovozlarni yuboring (variant raqami va son, bir nechtasini har birini yangi qatordan yoki vergul bilan):\n' +
    '• qo‘shish: <code>3+25</code> — 3-variantga 25 ta qog‘oz ovoz qo‘shiladi\n' +
    '• ayirish (xato bo‘lsa): <code>3-5</code>\n' +
    '• aniq son qilib belgilash: <code>3=40</code> — 3-variantning qog‘oz ovozi 40 ta bo‘ladi\n' +
    `• hammasiga birdan: ${poll.options.length} ta son, har biri yangi qatordan (har biriga qo‘shiladi)\n\n` +
    'Kiritilgandan keyin tasdiqlaysiz — so‘ng kanal postidagi sonlar, TOP-3 va reja ranglari yangilanadi.\n' +
    'Bekor qilish: /cancel'
  );
}

// Matnni o‘zgarishlarga aylantirish: [{i, op:'+'|'-'|'=', n}]
function parsePaperInput(poll, text) {
  const n = poll.options.length;
  const parts = text
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!parts.length) return { error: 'Hech narsa kiritilmadi.' };
  // Faqat sonlar — har bir variantga tartib bilan qo‘shiladi
  if (parts.every((x) => /^\d+$/.test(x))) {
    if (parts.length !== n) {
      return { error: `${parts.length} ta son yuborildi, variantlar esa ${n} ta. Masalan: <code>3+25</code>` };
    }
    return { changes: parts.map((x, i) => ({ i, op: '+', n: Number(x) })).filter((c) => c.n > 0) };
  }
  const changes = [];
  for (const x of parts) {
    const mm = /^(\d+)\s*(?:-?\s*variant\s*)?([+=\-])\s*(\d+)$/i.exec(x);
    if (!mm) return { error: `Tushunarsiz: <code>${esc(x)}</code>. Masalan: <code>3+25</code>, <code>3-5</code> yoki <code>3=40</code>` };
    const i = Number(mm[1]) - 1;
    if (i < 0 || i >= n) return { error: `${mm[1]}-variant yo‘q (1 dan ${n} gacha).` };
    const v = Number(mm[3]);
    if (v > MAX_PAPER) return { error: `Son juda katta: ${v}.` };
    changes.push({ i, op: mm[2], n: v });
  }
  return { changes };
}

// O‘zgarishlarni joriy qog‘oz ovozlarga qo‘llash (natija oldindan ko‘rsatiladi)
function applyPaper(paper, changes) {
  const next = {};
  for (const c of changes) {
    const cur = next[c.i] ?? Number(paper[c.i] || 0);
    next[c.i] = c.op === '+' ? cur + c.n : c.op === '-' ? cur - c.n : c.n;
  }
  return next;
}

async function openPaper(ctx, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  await saveState(ctx.user.id, { step: 'edit_paper', pollId: poll.id });
  return respond(ctx, await paperPrompt(poll));
}

async function paperCommand(m, text) {
  const ctx = { user: m.from };
  const mm = /^\/\S+\s+(\d+)\s*([\s\S]*)$/.exec(text);
  if (mm) {
    const poll = await db().get(pollKey(Number(mm[1])));
    if (!poll) return send(m.from.id, '❗️ So‘rovnoma topilmadi.');
    if (!mm[2].trim()) return openPaper(ctx, poll.id);
    await saveState(m.from.id, { step: 'edit_paper', pollId: poll.id });
    return paperInput(m.from, poll, mm[2]);
  }
  const active = [];
  for (const id of await db().lrange('polls', 0, 49)) {
    const poll = await db().get(pollKey(id));
    if (poll && !poll.closed) active.push(poll);
  }
  if (!active.length) return send(m.from.id, 'Faol so‘rovnoma yo‘q. Yakunlangan so‘rovnoma uchun: <code>/qogoz ID</code>');
  if (active.length === 1) return openPaper(ctx, active[0].id);
  const kb = active
    .slice(0, 20)
    .map((p) => [{ text: `#${p.id} ${pollTitle(p).slice(0, 40)}`, callback_data: `pp:${p.id}` }]);
  return send(m.from.id, '📝 Qaysi so‘rovnomaga qog‘oz ovozlarni kiritamiz?', { reply_markup: { inline_keyboard: kb } });
}

// Kiritilgan matn → oldindan ko‘rish va tasdiqlash
async function paperInput(from, poll, text) {
  const uid = from.id;
  const { changes, error } = parsePaperInput(poll, text);
  if (error) return send(uid, await paperPrompt(poll, `❗️ ${error}`));
  if (!changes.length) return send(uid, await paperPrompt(poll, '❗️ Hech qanday o‘zgarish yo‘q.'));
  const paper = await getPaper(poll.id);
  const next = applyPaper(paper, changes);
  const bad = Object.entries(next).find(([, v]) => v < 0);
  if (bad) {
    return send(
      uid,
      await paperPrompt(
        poll,
        `❗️ ${Number(bad[0]) + 1}-variantning qog‘oz ovozi manfiy bo‘lib qoladi (hozir ${Number(paper[bad[0]] || 0)} ta).`,
      ),
    );
  }
  const online = await getOnline(poll.id);
  const lines = Object.entries(next).map(([i, v]) => {
    const was = Number(paper[i] || 0);
    const d = v - was;
    const o = Number(online[i] || 0);
    return (
      `${Number(i) + 1}. <b>${esc(poll.options[i])}</b>\n` +
      `   📝 ${was} → <b>${v}</b> (${d >= 0 ? '+' : ''}${d}) · jami: ${o + was} → <b>${o + v}</b>`
    );
  });
  await saveState(uid, { step: 'edit_paper', pollId: poll.id, pending: next });
  return send(
    uid,
    `📝 <b>So‘rovnoma #${poll.id} — tasdiqlang</b>\n\n${lines.join('\n')}\n\nTo‘g‘rimi? Tasdiqlangach kanal postidagi sonlar yangilanadi.`,
    {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Tasdiqlash', callback_data: `ppok:${poll.id}` },
            { text: '❌ Bekor qilish', callback_data: 'cancel' },
          ],
        ],
      },
    },
  );
}

async function paperConfirm(q, id) {
  const uid = q.from.id;
  const ctx = { user: q.from, cbq: q };
  // getdel — ikki marta bosilsa ham bir marta qo‘shiladi
  const st = await db().getdel(stateKey(uid));
  if (!st || st.step !== 'edit_paper' || st.pollId !== id || !st.pending) {
    if (st) await saveState(uid, st); // boshqa holat bo‘lsa — joyiga qaytaramiz
    return answer(q, 'Bu amal eskirgan.', true);
  }
  const poll = await db().get(pollKey(id));
  if (!poll) return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  const before = await getPaper(id);
  const upd = {};
  for (const [i, v] of Object.entries(st.pending)) if (Number(i) < poll.options.length) upd[i] = Math.max(0, Number(v));
  await db().hset(paperKey(id), upd);
  await db().lpush(
    paperLogKey(id),
    {
      t: Date.now(),
      by: uid,
      name: userName(q.from),
      ch: Object.entries(upd).map(([i, v]) => [Number(i), Number(before[i] || 0), v]),
    },
  );
  const ok = await refreshPost(poll);
  await respond(
    ctx,
    '✅ <b>Qog‘oz ovozlar qo‘shildi.</b>\n' +
      (ok ? 'Kanal postidagi sonlar, TOP-3 va reja ranglari yangilandi.' : '⚠️ Post hozir yangilanmadi — 1 daqiqa ichida avtomatik yangilanadi.'),
  );
  await saveState(uid, { step: 'edit_paper', pollId: id });
  return send(uid, await paperPrompt(poll, '➕ Yana kiritishingiz mumkin (tugatish: /cancel).'), {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '📊 Natijalar', callback_data: `res:${id}` },
          { text: '🧾 Kiritish tarixi', callback_data: `pph:${id}` },
        ],
      ],
    },
  });
}

async function paperHistory(q, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return answer(q, 'So‘rovnoma topilmadi.', true);
  const log = await db().lrange(paperLogKey(id), 0, 29);
  await answer(q).catch(() => {});
  if (!log.length) return send(q.from.id, `🧾 So‘rovnoma #${id}: qog‘oz ovozlar hali kiritilmagan.`);
  const lines = log.map((e) => {
    const ch = (e.ch || [])
      .map(([i, a, b]) => `${i + 1}-variant: ${a} → ${b} (${b - a >= 0 ? '+' : ''}${b - a})`)
      .join('; ');
    return `• ${fmtDate(e.t)} — <b>${esc(e.name || String(e.by))}</b>\n   ${esc(ch)}`;
  });
  return send(q.from.id, `🧾 <b>So‘rovnoma #${id} — qog‘oz ovozlar tarixi</b> (oxirgi ${log.length} ta)\n\n${lines.join('\n')}`);
}

async function setClosed(uid, id, closed) {
  const poll = await db().get(pollKey(id));
  if (!poll) return send(uid, `❗️ So‘rovnoma topilmadi. Masalan: /${closed ? 'close' : 'open'} 1`);
  let note = '';
  poll.closed = closed;
  poll.closedReason = closed ? 'manual' : null;
  if (!closed) {
    await db().del(`closing:${id}`);
    if (poll.deadline && poll.deadline <= Date.now()) {
      poll.deadline = null;
      note = '\n\nMuddat o‘tib ketgani uchun olib tashlandi. Yangi muddat: <code>/deadline ' + id + ' 3 kun</code>';
    }
  }
  await db().set(pollKey(id), poll);
  await refreshPost(poll);
  return send(uid, (closed ? `🔒 So‘rovnoma #${id} yakunlandi.` : `🟢 So‘rovnoma #${id} qayta ochildi.`) + note);
}

// /deadline ID 25.12.2026 18:00 · /deadline ID 3 kun · /deadline ID off
async function setDeadline(uid, args) {
  const id = Number(args[0]);
  const value = args.slice(1).join(' ');
  const usage =
    '❗️ Foydalanish:\n<code>/deadline ID 25.12.2026 18:00</code>\n<code>/deadline ID 3 kun</code>\n<code>/deadline ID off</code> — muddatni olib tashlash';
  const poll = await db().get(pollKey(id));
  if (!poll || !value) return send(uid, usage);
  let msg;
  if (['off', 'yoq', 'yo‘q', "yo'q", '0'].includes(value.toLowerCase())) {
    poll.deadline = null;
    msg = `⏳ So‘rovnoma #${id} muddati olib tashlandi.`;
  } else {
    const ts = parseDeadline(value);
    if (!ts) return send(uid, usage);
    if (ts <= Date.now() + 60e3) return send(uid, '❗️ Muddat kelajakdagi vaqt bo‘lishi kerak.');
    poll.deadline = ts;
    msg = `⏳ So‘rovnoma #${id} muddati: <b>${fmtDate(ts)}</b> (qoldi ${fmtLeft(ts - Date.now())}).`;
  }
  // Muddat tugagani uchun yopilgan bo‘lsa — yangi muddat bilan qayta ochiladi
  if (poll.closed && poll.closedReason === 'deadline') {
    poll.closed = false;
    poll.closedReason = null;
    await db().del(`closing:${id}`);
    msg += '\n🟢 So‘rovnoma qayta ochildi.';
  }
  await db().set(pollKey(id), poll);
  await refreshPost(poll);
  return send(uid, msg);
}

// ───────────────────────── update router ─────────────────────────

async function onMessage(m) {
  if (m.chat.type !== 'private' || !m.from) return;
  const uid = m.from.id;
  const text = (m.text || '').trim();
  const [cmdRaw = '', ...args] = text.split(/\s+/);
  const arg = args[0];
  const cmd = cmdRaw.startsWith('/') ? cmdRaw.split('@')[0].toLowerCase() : '';

  if (cmd === '/start') {
    // iqtidorasti.uz so‘rovnomasi: Telegram akkauntni tasdiqlash (oddiy /start javobi o‘rniga)
    if (isSurveyCode(arg)) return surveyStart(m, arg);
    const p = /^v(\d+)_(\d+)$/.exec(arg || '');
    if (p) return tryVote({ user: m.from }, Number(p[1]), Number(p[2]));
    if (!isAdmin(uid)) return gate({ user: m.from });
    // Admin menyusidagi buyruqlarni yangilab qo‘yamiz (yangi buyruqlar avtomatik paydo bo‘ladi)
    await tg('setMyCommands', { commands: ADMIN_COMMANDS, scope: { type: 'chat', chat_id: uid } }).catch(() => {});
    return send(uid, ADMIN_HELP);
  }

  // Oddiy foydalanuvchi: har qanday xabarda majburiy a’zolik tekshiriladi
  if (!isAdmin(uid)) return gate({ user: m.from });

  switch (cmd) {
    case '/new':
      await saveState(uid, { step: 'photo' });
      await db().del(albumKey(uid));
      return send(
        uid,
        '🖼 So‘rovnoma uchun <b>rasm</b> yuboring.\n\n' +
          `• bitta rasm yoki bir nechta rasmni birga (albom, ${MAX_ALBUM} tagacha) yuborishingiz mumkin\n` +
          '• rasm ostiga matn (caption) ham yozishingiz mumkin',
      );
    case '/cancel':
      await db().del(stateKey(uid));
      await db().del(albumKey(uid));
      return send(uid, '❌ Bekor qilindi.');
    case '/stats':
    case '/polls':
      return showStats({ user: m.from });
    case '/results':
      return arg ? showResults({ user: m.from }, Number(arg)) : showStats({ user: m.from });
    case '/target':
      return setTarget(uid, args);
    case '/reja':
      return rejaCommand(m, text);
    case '/audit':
    case '/nakrutka':
      return auditCommand(m, args);
    case '/qogoz':
    case '/paper':
      return paperCommand(m, text);
    case '/tahrir':
    case '/edit':
      return editCommand(m, text);
    case '/royxat':
    case '/voters':
      return royxatCommand(m, args);
    case '/chiqqanlar':
      return chiqqanlarCommand(m, args);
    case '/eslatma':
      return eslatmaCommand(m, args);
    case '/bloklaganlar':
      return bloklaganlarCommand(m, args);
    case '/kanallar':
    case '/channels':
      return kanallarCommand(m);
    case '/yuborilmadi':
      return yuborilmadiCommand(m, args);
    case '/deadline':
      return setDeadline(uid, args);
    case '/close':
      return setClosed(uid, Number(arg), true);
    case '/open':
      return setClosed(uid, Number(arg), false);
    case '/help':
      return send(uid, ADMIN_HELP);
  }

  const st = await db().get(stateKey(uid));
  if (st) return wizard(m, st);
  return send(uid, ADMIN_HELP);
}

async function onCallback(q) {
  const data = q.data || '';
  if (data === 'noop') return answer(q);
  if (data === 'closed') return answer(q, '🔒 Bu so‘rovnomada ovoz berish yakunlangan.', true);
  if (data === 'gate') return gate({ user: q.from, cbq: q });
  if (data === 'rj') return rejoinCheck(q);
  if (data.startsWith('dl:')) {
    const poll = await db().get(pollKey(Number(data.slice(3))));
    if (!poll) return answer(q);
    if (poll.closed || isExpired(poll)) return answer(q, '⏰ Ovoz berish muddati tugagan.', true);
    return answer(
      q,
      `⏳ Ovoz berish ${fmtDate(poll.deadline)} da tugaydi.\nQoldi: ${fmtLeft(poll.deadline - Date.now())}`,
      true,
    );
  }
  if (data.startsWith('chk:')) {
    const [, pollId, idx] = data.split(':');
    return tryVote({ user: q.from, cbq: q }, Number(pollId), Number(idx));
  }
  if (!isAdmin(q.from.id)) return answer(q);
  if (data === 'pub') return publish(q);
  if (data.startsWith('wp:')) {
    const st = await db().get(stateKey(q.from.id));
    const ch = st?.step === 'post' ? st.sugg?.[Number(data.slice(3))] : null;
    if (!ch) return answer(q, 'Bu amal eskirgan.', true);
    await answer(q);
    return choosePost(q.from.id, st, ch);
  }
  if (data.startsWith('wc:')) return channelsCallback(q, data.slice(3));
  if (data.startsWith('kch:')) return openChannelsEdit(q, Number(data.slice(4)));
  if (data.startsWith('au:')) {
    await answer(q, '🔎 Tahlil qilinmoqda…').catch(() => {});
    const v = await auditView(Number(data.slice(3)));
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('apf:')) return profileCheck(q, Number(data.slice(4)));
  if (data.startsWith('aut:')) {
    const v = await dynamicsView(Number(data.slice(4)));
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('auo:')) {
    const [, id, o] = data.split(':').map(Number);
    const v = await optionTimeline(id, o);
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('aukc:')) {
    const [, id, k] = data.split(':').map(Number);
    await answer(q, '📄 Fayl tayyorlanmoqda…').catch(() => {});
    return sendSpikeCsv(q.from.id, id, k);
  }
  if (data.startsWith('auk:')) {
    const [, id, k] = data.split(':').map(Number);
    await answer(q, '🔬 Tahlil qilinmoqda…').catch(() => {});
    const v = await spikeView(id, k);
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('mcp:')) return memberPicker({ user: q.from, cbq: q }, Number(data.slice(4)));
  if (data.startsWith('mcs:') || data.startsWith('mcf:')) {
    const [, id, ch] = splitCb(data);
    if (data.startsWith('mcf:')) await db().del(memKey(Number(id), ch));
    return memberCheck({ user: q.from, cbq: q }, Number(id), ch);
  }
  if (data.startsWith('mcv:')) {
    const [, id, ch] = splitCb(data);
    const v = await memberView(Number(id), ch);
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('mcl:')) {
    const [, id, ch, page] = splitCb(data);
    const v = await memberListView(Number(id), ch, Number(page) || 0);
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('mct:')) {
    await saveState(q.from.id, { step: 'mem_ch', pollId: Number(data.slice(4)) });
    return respond(
      { user: q.from, cbq: q },
      '📢 Qaysi kanal bo‘yicha tekshiramiz? Kanalni yuboring: <code>@kanal</code>, <code>https://t.me/kanal</code> ' +
        'yoki undan biror postni forward qiling.\n⚠️ Bot o‘sha kanalda <b>admin</b> bo‘lishi shart.\n\nBekor qilish: /cancel',
    );
  }
  if (data.startsWith('aus:')) {
    const [, id, page] = data.split(':').map(Number);
    const v = await auditSuspectsView(id, page);
    return respond({ user: q.from, cbq: q }, v.text, v.markup);
  }
  if (data.startsWith('auc:')) {
    await answer(q, '📄 Fayl tayyorlanmoqda…').catch(() => {});
    return sendAuditCsv(q.from.id, Number(data.slice(4)));
  }
  if (data.startsWith('pp:')) return openPaper({ user: q.from, cbq: q }, Number(data.slice(3)));
  if (data.startsWith('ppok:')) return paperConfirm(q, Number(data.slice(5)));
  if (data.startsWith('pph:')) return paperHistory(q, Number(data.slice(4)));
  if (data.startsWith('reja:')) return openReja({ user: q.from, cbq: q }, Number(data.slice(5)));
  if (data.startsWith('edt:')) return openEdit({ user: q.from, cbq: q }, Number(data.slice(4)));
  if (data.startsWith('vt:')) {
    const [, id, opt, page] = data.split(':').map(Number);
    const view = await votersView(id, opt, page);
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('rmp:')) {
    const view = await remindPreview(Number(data.slice(4)));
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('rms:')) return sendReminders(q, Number(data.slice(4)));
  if (data.startsWith('bl:')) {
    const [, id, page] = data.split(':').map(Number);
    const view = await blockedView(id, page);
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('bk:')) return checkBlocked(q, Number(data.slice(3)));
  if (data.startsWith('rl:')) {
    const [, id, mode, page] = data.split(':');
    const view = await remindLogView(Number(id), mode, Number(page));
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('rlc:')) {
    await answer(q, '📄 Fayl tayyorlanmoqda…');
    return sendRemindCsv(q.from.id, Number(data.slice(4)));
  }
  if (data.startsWith('rmx:')) return respond({ user: q.from, cbq: q }, '❌ Eslatma yuborish bekor qilindi.');
  if (data.startsWith('ls:')) {
    const view = await leftStatsView(Number(data.slice(3)) || 0);
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('lf:') || data.startsWith('rt:')) {
    const [, id, page] = data.split(':').map(Number);
    const view = await leftView(id, page, data.startsWith('rt:') ? 'back' : 'left');
    return respond({ user: q.from, cbq: q }, view.text, view.markup);
  }
  if (data.startsWith('csv:')) {
    await answer(q, 'Fayl tayyorlanmoqda…');
    return sendCsv(q.from.id, Number(data.slice(4))).catch((e) => send(q.from.id, `❌ ${esc(e.message)}`));
  }
  if (data === 'stats') return showStats({ user: q.from, cbq: q });
  if (data.startsWith('res:')) return showResults({ user: q.from, cbq: q }, Number(data.slice(4)));
  if (data === 'alb') return albumDone(q);
  if (data === 'cancel') {
    await db().del(stateKey(q.from.id));
    await db().del(albumKey(q.from.id));
    return respond({ user: q.from, cbq: q }, '❌ Bekor qilindi.');
  }
  return answer(q);
}

// ───────────────────────── kanaldan chiqib ketish ─────────────────────────

// Kanal identifikatorini solishtirish: '@username' yoki '-100...' ID
const sameChat = (ch, chat) =>
  ch === String(chat.id) || (chat.username && ch.toLowerCase() === `@${chat.username}`.toLowerCase());

// Foydalanuvchi asosiy kanaldan (so‘rovnoma joylangan) yoki majburiy kanallardan biridan chiqsa —
// faol so‘rovnomalardagi ovozi bekor qilinadi, statistikadan ayiriladi va jurnalga yoziladi
async function onChatMember(u) {
  const user = u.new_chat_member?.user;
  if (!user || user.is_bot) return;
  const was = isMember(u.old_chat_member);
  const now = isMember(u.new_chat_member);
  if (was && !now) return onLeave(u, user);
  if (!was && now) return onRejoin(u, user);
}

async function onLeave(u, user) {
  const chat = u.chat;
  const chName = chat.username ? `@${chat.username}` : chat.title || String(chat.id);
  const removed = [];
  const affected = []; // ovozi ayirilgan so‘rovnomalarning kanallari — «qaytish» tugmalari uchun
  const ids = await db().lrange('polls', 0, 49);
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (!poll || poll.closed) continue;
    // Faqat shu so‘rovnomaga majburiy bo‘lgan kanaldan chiqsa
    const chans = await pollChannels(poll);
    if (!chans.some((ch) => sameChat(ch, chat))) continue;
    const prev = await db().hget(votersKey(id), String(user.id));
    if (prev === null || prev === undefined) continue;
    // hdel — bir xil yangilik ikki marta kelsa ham ovoz bir marta ayiriladi
    if (!(await db().hdel(votersKey(id), String(user.id)))) continue;
    await db().hincrby(countsKey(id), String(prev), -1);
    await db().hincrby(leftKey(id), String(prev), 1);
    await db().hset(pendingKey(id), { [String(user.id)]: Number(prev) });
    const info = (await db().hget(infoKey(id), String(user.id))) || {};
    await db().lpush(leftLogKey(id), {
      id: user.id,
      n: fullName(user),
      u: user.username || null,
      o: Number(prev),
      ch: chName,
      st: u.new_chat_member.status, // left — o‘zi chiqdi, kicked — chiqarib yuborildi
      vt: info.t || null, // ovoz bergan vaqti
      t: Date.now(),
    });
    await refreshPost(poll);
    removed.push(poll.options[Number(prev)]);
    for (const c of chans) if (!affected.some((x) => sameCh(x, c))) affected.push(c);
  }

  // iqtidorasti.uz platformasida tasdiqlangan talaba platforma kanallaridan chiqdimi
  const sv = await platformLeave(user, chat).catch((e) => {
    console.error('platform leave:', e.message);
    return null;
  });
  if (!removed.length && !sv) return;
  if (sv) for (const c of sv.chans) if (!affected.some((x) => sameCh(x, c))) affected.push(c);

  const kicked = u.new_chat_member.status === 'kicked';
  let text = `${greeting(user)}\n\nSiz <b>${esc(chName)}</b> kanalidan chiqib ketdingiz.`;
  if (removed.length) {
    text +=
      ' Shu sababli so‘rovnomada bergan ovozingiz vaqtincha hisobdan chiqarildi:\n' +
      removed.map((o) => `• <b>${esc(o)}</b>`).join('\n');
  }
  if (sv && removed.length) {
    text += '\n\n📝 Bu <b>iqtidorasti.uz</b> platformasidagi so‘rovnomada bergan ovozingizga ham taalluqli.';
  } else if (sv) {
    text +=
      '\n\n📝 <b>iqtidorasti.uz</b> platformasidagi so‘rovnomada bergan ovozingiz bekor qilinmasligi uchun ' +
      `kanalga qayta a’zo bo‘ling.${kicked ? '' : ' Buning uchun quyidagi tugmani bosing.'}`;
  }
  let markup;
  if (kicked) {
    // Chiqarib yuborilgan (ban) — havola orqali qayta kira olmaydi
    text += '\n\nSizni kanal adminlari chiqarib yuborgan. Qaytish uchun kanal adminlariga murojaat qiling.';
  } else {
    if (removed.length) {
      text +=
        '\n\n📢 Ovozingiz bekor bo‘lib qolmasligi uchun kanalga qayta a’zo bo‘ling — ovozingiz avtomatik ' +
        'ravishda o‘sha variantga qaytadi. Buning uchun quyidagi tugmani bosing.';
    }
    markup = await rejoinMarkup(user.id, chat, affected);
  }
  const back = sv ? surveyButton(sv.linked.url) : null;
  if (back) markup = { inline_keyboard: [...(markup?.inline_keyboard || []), [back]] };
  text += `\n\n${GOODBYE}`;
  await send(user.id, text, markup ? { reply_markup: markup } : {}).catch(() => {});
}

// Platforma (iqtidorasti.uz) kanallari — faol so‘rovnomalarning majburiy kanallari
async function platformLeave(user, chat) {
  const linked = await getLinked(user.id);
  if (!linked) return null;
  const chans = await activeChannels();
  if (!chans.some((ch) => sameChat(ch, chat))) return null;
  // Bir xil yangilik qayta kelsa — ikkinchi marta yozmaymiz
  if (!(await db().set(`svleft:${user.id}:${chat.id}`, 1, { nx: true, ex: 600 }))) return null;
  await db().set(`svout:${user.id}`, 1, { ex: 30 * 24 * 3600 });
  return { linked, chans };
}

// Platforma talabasi barcha kanallarga qaytdimi — qaytgan bo‘lsa, rahmat matni (aks holda null)
async function platformBack(user, chat) {
  if (!(await db().get(`svout:${user.id}`))) return null;
  const linked = await getLinked(user.id);
  if (!linked) return null;
  const chans = await activeChannels();
  if (chat && !chans.some((ch) => sameChat(ch, chat))) return null;
  if ((await missingChannels(user.id, chans)).length) return null;
  await db().del(`svout:${user.id}`);
  return {
    linked,
    text: '📝 Siz barcha kanallarga a’zosiz — <b>iqtidorasti.uz</b> platformasidagi so‘rovnoma sharti bajarildi.',
  };
}

// «Kanalga qaytish» tugmalari: foydalanuvchi a’zo bo‘lmagan barcha kanallar (asosiy kanal birinchi)
async function rejoinMarkup(userId, chat, channels) {
  let missing = [];
  try {
    missing = await missingChannels(userId, channels?.length ? channels : await activeChannels());
  } catch (e) {
    console.error('rejoin getChatMember:', e.message);
  }
  if (!missing.length) missing = [chat.username ? `@${chat.username}` : String(chat.id)];
  return subscribeMarkup(missing, 'rj', (t) => `📢 Kanalga qaytish — ${t}`);
}

// Kanalga qayta a’zo bo‘ldi — barcha majburiy kanallarga a’zo bo‘lsa, ayirilgan ovozi avvalgi variantiga qaytadi.
// Yopilgan yoki muddati tugagan so‘rovnomalarda tiklanmaydi
async function onRejoin(u, user) {
  const chat = u.chat;
  const chName = chat.username ? `@${chat.username}` : chat.title || String(chat.id);
  const r = await restoreVotes(user, chName, async (poll) => (await pollChannels(poll)).some((ch) => sameChat(ch, chat)));
  const sv = await platformBack(user, chat).catch((e) => {
    console.error('platform rejoin:', e.message);
    return null;
  });
  if (!r.restored.length && !sv) return;
  let text;
  if (r.restored.length) {
    text =
      `♻️ Siz <b>${esc(chName)}</b> kanaliga qayta a’zo bo‘ldingiz — ovozingiz tiklandi:\n` +
      r.restored.map((x) => `• <b>${esc(x.name)}</b>`).join('\n') +
      (await leaveWarning(await pollChannels(r.restored[0].poll)));
    if (sv) text += `\n\n${sv.text}`;
  } else {
    text = `🙏 Rahmat, ${greetName(user)}! Siz <b>${esc(chName)}</b> kanaliga qayta a’zo bo‘ldingiz.\n\n${sv.text}\n\n${GOODBYE}`;
  }
  const back = sv ? surveyButton(sv.linked.url) : null;
  await send(user.id, text, back ? { reply_markup: { inline_keyboard: [[back]] } } : {}).catch(() => {});
}

// Ayirilgan ovozlarni qaytarish — har bir so‘rovnomada uning barcha majburiy kanallariga a’zo bo‘lsa.
// Qaytaradi: { restored: [{ poll, name }], missing: [hali a’zo bo‘lmagan kanallar], error }
async function restoreVotes(user, chName, match = () => true) {
  const ids = await db().lrange('polls', 0, 49);
  const todo = [];
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (!poll || poll.closed || isExpired(poll)) continue;
    if (!(await match(poll))) continue;
    const prev = await db().hget(pendingKey(id), String(user.id));
    if (prev !== null && prev !== undefined) todo.push({ poll, prev: Number(prev) });
  }
  const restored = [];
  const missing = [];
  if (!todo.length) return { restored, missing };

  // A’zolik natijasini kanal bo‘yicha eslab qolamiz (bir nechta so‘rovnomada bir xil kanal bo‘lsa)
  const memo = new Map();
  const missingOf = async (chans) => {
    const out = [];
    for (const ch of chans) {
      const k = String(ch).toLowerCase();
      if (!memo.has(k)) memo.set(k, (await missingChannels(user.id, [ch])).length > 0);
      if (memo.get(k)) out.push(ch);
    }
    return out;
  };

  for (const { poll, prev } of todo) {
    const id = poll.id;
    const chans = await pollChannels(poll);
    let miss;
    try {
      miss = await missingOf(chans);
    } catch (e) {
      console.error('rejoin getChatMember:', e.message);
      return { restored, missing, error: true };
    }
    // Boshqa majburiy kanaldan ham chiqqan bo‘lsa — u yerga ham qaytguncha kutamiz
    if (miss.length) {
      for (const c of miss) if (!missing.some((x) => sameCh(x, c))) missing.push(c);
      continue;
    }
    // hdel — ikki marta kelgan yangilik ovozni ikki marta qaytarmasin
    if (!(await db().hdel(pendingKey(id), String(user.id)))) continue;
    // hsetnx — agar o‘zi allaqachon qayta ovoz bergan bo‘lsa, tiklanmaydi
    if (!(await db().hsetnx(votersKey(id), String(user.id), prev))) continue;
    await db().hincrby(countsKey(id), String(prev), 1);
    await db().hincrby(leftKey(id), String(prev), -1);
    await db().lpush(leftLogKey(id), {
      type: 'restore',
      id: user.id,
      n: fullName(user),
      u: user.username || null,
      o: prev,
      ch: chName || chans.join(', '),
      t: Date.now(),
    });
    await refreshPost(poll);
    restored.push({ poll, name: poll.options[prev] });
  }
  return { restored, missing };
}

// «✅ A’zo bo‘ldim — tekshirish» (chiqib ketganlarga yuborilgan xabarda).
// Odatda ovoz kanalga qaytgan zahoti avtomatik tiklanadi; bu tugma — zaxira yo‘l
async function rejoinCheck(q) {
  const user = q.from;
  const r = await restoreVotes(user, null);
  if (r.error) return answer(q, '⚠️ A’zolikni tekshirib bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.', true);
  // Platforma talabasi: faol so‘rovnomalar kanallariga ham qaytganmi
  const linked = await getLinked(user.id).catch(() => null);
  let svMissing = [];
  if (linked) {
    try {
      svMissing = await missingChannels(user.id, await activeChannels());
    } catch {}
    for (const c of svMissing) if (!r.missing.some((x) => sameCh(x, c))) r.missing.push(c);
  }
  if (!r.restored.length && r.missing.length) return answer(q, '❌ Siz hali barcha kanallarga qaytmagansiz!', true);
  if (linked && !svMissing.length && !r.restored.length) {
    await db().del(`svout:${user.id}`);
    const back = surveyButton(linked.url);
    return respond(
      { user, cbq: q },
      `🙏 Rahmat, ${greetName(user)}! Siz barcha kanallarga a’zosiz — <b>iqtidorasti.uz</b> platformasidagi ` +
        `so‘rovnoma sharti bajarildi.\n\n${GOODBYE}`,
      back ? { inline_keyboard: [[back]] } : undefined,
    );
  }
  const warn = await leaveWarning(r.restored.length ? await pollChannels(r.restored[0].poll) : undefined);
  let text = r.restored.length
    ? '♻️ Kanallarga qaytdingiz — ovozingiz tiklandi:\n' + r.restored.map((x) => `• <b>${esc(x.name)}</b>`).join('\n') + warn
    : '✅ Siz barcha kanallarga a’zosiz. Ovozingiz allaqachon tiklangan.' + warn;
  let markup;
  if (linked && !svMissing.length) {
    await db().del(`svout:${user.id}`);
    text += '\n\n📝 <b>iqtidorasti.uz</b> platformasidagi so‘rovnoma sharti ham bajarildi.';
    const back = surveyButton(linked.url);
    if (back) markup = { inline_keyboard: [[back]] };
  }
  if (r.missing.length) {
    // Boshqa so‘rovnoma uchun hali qaytmagan kanallari bor
    text += '\n\n📢 Boshqa so‘rovnomadagi ovozingizni tiklash uchun quyidagi kanallarga ham qayting:';
    const sub = await subscribeMarkup(r.missing, 'rj', (t) => `📢 Kanalga qaytish — ${t}`);
    markup = { inline_keyboard: [...sub.inline_keyboard, ...(markup?.inline_keyboard || [])] };
  }
  return respond({ user, cbq: q }, text, markup);
}

// ───────────────────────── /royxat — kim kimga ovoz bergan (faqat adminlar) ─────────────────────────

const PAGE = 20;

// ID 1315159345 (Feruza Xankeldiyeva, @feruza)
const who = (id, name, username) => {
  const extra = [name && esc(name), username && `@${esc(username)}`].filter(Boolean).join(', ');
  return `ID <a href="tg://user?id=${id}">${id}</a>${extra ? ` (${extra})` : ''}`;
};

// Ismi saqlanmagan (eski) ovozlar uchun ism va username ni Telegram’dan olib, saqlab qo‘yish.
// Ovoz berganlar botni ishga tushirgan, shuning uchun getChat ularni ko‘ra oladi
async function fillNames(pollId, list, { limit = 40, timeMs = 7000 } = {}) {
  const missing = list.filter((v) => !v.n && !v.f).slice(0, limit);
  if (!missing.length) return;
  const started = Date.now();
  const upd = {};
  for (let i = 0; i < missing.length && Date.now() - started < timeMs; i += 20) {
    await Promise.all(
      missing.slice(i, i + 20).map(async (v) => {
        try {
          const c = await tg('getChat', { chat_id: v.id });
          v.n = [c.first_name, c.last_name].filter(Boolean).join(' ') || null;
          v.u = c.username || null;
        } catch {
          v.f = 1; // topilmadi (masalan, botni bloklagan) — qayta so‘ramaymiz
        }
        upd[v.id] = { n: v.n || null, u: v.u || null, t: v.t || null, ...(v.f ? { f: 1 } : {}) };
      }),
    );
  }
  if (Object.keys(upd).length) await db().hset(infoKey(pollId), upd);
}

async function votersOf(poll) {
  const voters = (await db().hgetall(votersKey(poll.id))) || {};
  const info = (await db().hgetall(infoKey(poll.id))) || {};
  return Object.entries(voters)
    .map(([id, o]) => ({ id, o: Number(o), ...(info[id] || {}) }))
    .sort((a, b) => (b.t || 0) - (a.t || 0)); // eng yangisi yuqorida
}

async function leftOf(poll) {
  return (await db().lrange(leftLogKey(poll.id), 0, -1)) || [];
}

const pager = (prefix, page, pages) => {
  if (pages <= 1) return [];
  const row = [];
  if (page > 0) row.push({ text: '◀️', callback_data: `${prefix}:${page - 1}` });
  row.push({ text: `${page + 1} / ${pages}`, callback_data: 'noop' });
  if (page < pages - 1) row.push({ text: '▶️', callback_data: `${prefix}:${page + 1}` });
  return [row];
};

// Ovoz berganlar ro‘yxati. opt — faqat shu variant (1 dan), 0 — hammasi
async function votersView(id, opt = 0, page = 0) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  let list = await votersOf(poll);
  const total = list.length;
  if (opt) list = list.filter((v) => v.o === opt - 1);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const pageItems = list.slice(page * PAGE, (page + 1) * PAGE);
  await fillNames(id, pageItems);
  const lines = pageItems.map(
    (v, k) =>
      `${page * PAGE + k + 1}. ${who(v.id, v.n, v.u)} → <b>${esc(poll.options[v.o] ?? '?')}</b>` +
      (v.t ? ` · ${fmtDate(v.t)}` : ''),
  );
  const leftCount = sumOf(await db().hgetall(leftKey(id)));
  const head =
    `👥 <b>So‘rovnoma #${id} — ovoz berganlar</b>\n` +
    (opt ? `Variant: <b>${esc(poll.options[opt - 1])}</b> — ${list.length} ta\n` : '') +
    `Jami faol ovozlar: <b>${total}</b> · 🚪 ayirilgan: <b>${leftCount}</b>`;
  const kb = [...pager(`vt:${id}:${opt}`, page, pages), ...(await listNav(poll, 'voters'))];
  // Variant bo‘yicha filtr
  const filters = poll.options.map((o, i) => ({
    text: `${opt === i + 1 ? '✅ ' : ''}${i + 1}. ${o}`.slice(0, 30),
    callback_data: `vt:${id}:${i + 1}:0`,
  }));
  if (opt) filters.unshift({ text: 'Hammasi', callback_data: `vt:${id}:0:0` });
  for (let i = 0; i < filters.length; i += 2) kb.push(filters.slice(i, i + 2));
  return {
    text: `${head}\n\n${lines.join('\n') || 'Hali ovoz yo‘q.'}`,
    markup: { inline_keyboard: kb },
  };
}

// Kanaldan chiqib ketgani uchun ovozi ayirilganlar
// Admin ro‘yxatlari orasida o‘tish tugmalari
async function listNav(poll, current) {
  const log = await leftOf(poll);
  const back = log.filter((v) => v.type === 'restore').length;
  const left = log.length - back;
  const id = poll.id;
  const btn = (key, text, data) => ({ text: current === key ? `• ${text} •` : text, callback_data: data });
  return [
    [btn('left', `🚪 Chiqib ketganlar (${left})`, `lf:${id}:0`), btn('back', `♻️ Qaytganlar (${back})`, `rt:${id}:0`)],
    [btn('voters', '👥 Ovoz berganlar', `vt:${id}:0:0`), { text: '📄 Excel (CSV)', callback_data: `csv:${id}` }],
    [btn('lstats', '📊 Chiqib ketish statistikasi', `ls:${id}`)],
  ];
}

// ───────────────────────── /chiqqanlar — chiqib ketish statistikasi (faqat adminlar) ─────────────────────────

// Bitta so‘rovnoma (id) yoki barcha so‘rovnomalar (id = 0) bo‘yicha: nechta odam chiqib ketgan,
// qaysi kanaldan nechta, nechtasi qaytgan, hozir nechta ovoz ayirilgan
async function leftStatsView(id = 0) {
  let polls = [];
  if (id) {
    const poll = await db().get(pollKey(id));
    if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
    polls = [poll];
  } else {
    for (const pid of await db().lrange('polls', 0, 49)) {
      const poll = await db().get(pollKey(pid));
      if (poll) polls.push(poll);
    }
    if (!polls.length) return { text: 'Hali so‘rovnomalar yo‘q.' };
  }

  const everVoted = new Set(); // hech bo‘lmasa bir marta ovoz bergan odamlar
  const leftUsers = new Set();
  const backUsers = new Set();
  const chans = new Map(); // kanal → { left, kicked, users }
  const kickedUsers = new Set();
  const selfUsers = new Set();
  let nowRemoved = 0;
  const perPoll = [];
  const removedByOpt = {};

  for (const poll of polls) {
    const log = await leftOf(poll);
    const voters = (await db().hgetall(votersKey(poll.id))) || {};
    for (const uid of Object.keys(voters)) everVoted.add(`${poll.id}:${uid}`);
    let pl = 0;
    for (const v of log) {
      everVoted.add(`${poll.id}:${v.id}`);
      const uid = String(v.id);
      if (v.type === 'restore') {
        backUsers.add(uid);
        continue;
      }
      pl++;
      leftUsers.add(uid);
      const key = v.ch || '?';
      const c = chans.get(key.toLowerCase()) || { name: key, users: new Set(), kicked: new Set() };
      if (v.st === 'kicked') {
        c.kicked.add(uid);
        kickedUsers.add(uid);
      } else selfUsers.add(uid);
      c.users.add(uid);
      chans.set(key.toLowerCase(), c);
    }
    const removed = (await db().hgetall(leftKey(poll.id))) || {};
    const pr = sumOf(removed);
    nowRemoved += pr;
    if (id) for (const [o, n] of Object.entries(removed)) if (Number(n) > 0) removedByOpt[o] = Number(n);
    perPoll.push({ poll, left: pl, removed: pr });
  }

  // Kanallar tartibi: avval sozlamadagi kanallar (asosiy kanal birinchi), keyin boshqalari
  const order = (id ? await pollChannels(polls[0]) : await activeChannels()).map((c) => c.toLowerCase());
  const rank = (k) => (order.includes(k) ? order.indexOf(k) : order.length);
  const chanList = [...chans.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1].users.size - a[1].users.size);

  const pct = (a, b) => (b ? ` (${Math.round((a / b) * 100)}%)` : '');
  const title = id ? `So‘rovnoma #${id}` : `barcha so‘rovnomalar (${polls.length} ta)`;
  let text =
    `📊 <b>Chiqib ketish statistikasi — ${title}</b>\n\n` +
    `🚪 Kanaldan chiqib ketganlar: <b>${leftUsers.size}</b> kishi` +
    (id && everVoted.size ? ` — ovoz berganlarning ${Math.round((leftUsers.size / everVoted.size) * 100)}%` : '') +
    `\n      o‘zi chiqdi: <b>${selfUsers.size}</b> · chiqarib yuborildi: <b>${kickedUsers.size}</b>\n` +
    `♻️ Qaytib, ovozi tiklangan: <b>${backUsers.size}</b> kishi\n` +
    `➖ Hozir ham ayirilgan ovozlar: <b>${nowRemoved}</b>\n`;

  text += '\n<b>Kanallar bo‘yicha</b> (ovozi qaysi kanaldan chiqqani uchun ayirilgan):\n';
  text += chanList.length
    ? chanList
        .map(([, c]) => {
          const n = c.users.size;
          return (
            `• ${esc(c.name)} — <b>${n}</b> kishi${pct(n, leftUsers.size)}` +
            (c.kicked.size ? ` · shundan chiqarib yuborilgan: ${c.kicked.size}` : '')
          );
        })
        .join('\n')
    : 'Hali hech kim chiqib ketmagan.';

  if (id) {
    const poll = polls[0];
    const top = Object.entries(removedByOpt).sort((a, b) => b[1] - a[1]);
    if (top.length) {
      text +=
        '\n\n<b>Variantlar bo‘yicha hozir ayirilgan ovozlar:</b>\n' +
        top
          .slice(0, 15)
          .map(([o, n]) => `• ${esc(poll.options[o] ?? '?')} — <b>−${n}</b>`)
          .join('\n') +
        (top.length > 15 ? `\n… va yana ${top.length - 15} ta variant` : '');
    }
  } else if (polls.length > 1) {
    text +=
      '\n\n<b>So‘rovnomalar bo‘yicha:</b>\n' +
      perPoll
        .map(
          ({ poll, left, removed }) =>
            `• #${poll.id} ${poll.closed ? '🔒' : '🟢'} ${esc((poll.text || '').split('\n')[0].slice(0, 30))} — chiqish: <b>${left}</b>, hozir ayirilgan: <b>${removed}</b>`,
        )
        .join('\n');
  }
  text += '\n\n<i>Faqat ovoz bergandan keyin chiqib ketganlar hisoblanadi.</i>';

  const kb = id
    ? [
        [{ text: '🔄 Yangilash', callback_data: `ls:${id}` }],
        ...(remindable(polls[0]) && nowRemoved
          ? [[{ text: '📨 Chiqib ketganlarga eslatma yuborish', callback_data: `rmp:${id}` }]]
          : []),
        ...(await listNav(polls[0], 'lstats')),
      ]
    : [
        [{ text: '🔄 Yangilash', callback_data: 'ls:0' }],
        ...perPoll.slice(0, 10).map(({ poll }) => [{ text: `📊 #${poll.id} statistikasi`, callback_data: `ls:${poll.id}` }]),
      ];
  return { text, markup: { inline_keyboard: kb } };
}

// ───────────────────────── /eslatma — chiqib ketganlarga eslatma (faqat adminlar) ─────────────────────────

const remindedKey = (id) => `poll:${id}:reminded`; // uid → oxirgi eslatma vaqti
const remindLogKey = (id) => `poll:${id}:remindlog`; // uid → { s: holat, r: sabab, t, n, u, o }
const REMIND_GAP = 12 * 60 * 60 * 1000; // bir odamga 12 soatda ko‘pi bilan bitta eslatma
const REMIND_BUDGET = 25 * 1000; // bitta bosishda shuncha vaqt yuboramiz, qolgani — «Davom ettirish»
const REMIND_PARALLEL = 8;

const pollTitle = (poll) => (poll.text || '').split('\n')[0].slice(0, 80) || `So‘rovnoma #${poll.id}`;

// Ovozi ayirilgan va hali qaytmagan foydalanuvchilar (chiqarib yuborilganlar va yaqinda eslatilganlar bundan mustasno)
async function remindTargets(poll) {
  const pending = (await db().hgetall(pendingKey(poll.id))) || {};
  const latest = {};
  for (const v of await leftOf(poll)) if (!(String(v.id) in latest)) latest[String(v.id)] = v; // eng yangisi birinchi
  const reminded = (await db().hgetall(remindedKey(poll.id))) || {};
  const targets = [];
  let kicked = 0, recent = 0;
  for (const [uid, idx] of Object.entries(pending)) {
    const l = latest[uid];
    if (l && l.type !== 'restore' && l.st === 'kicked') {
      kicked++;
      continue;
    }
    if (reminded[uid] && Date.now() - Number(reminded[uid]) < REMIND_GAP) {
      recent++;
      continue;
    }
    targets.push({ id: Number(uid), o: Number(idx), n: l?.n || null, u: l?.u || null });
  }
  return { targets, kicked, recent };
}

// Shaxsiy murojaat: foydalanuvchining Telegram’dagi ismi bilan
const userName = (user) => [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.n || '';
const greeting = (user) => {
  const name = userName(user);
  return name ? `Assalomu alaykum, <b>${esc(name)}</b>! 👋` : 'Assalomu alaykum! 👋';
};
const greetName = (user) => (userName(user) ? `<b>${esc(userName(user))}</b>` : 'hurmatli foydalanuvchi');
const GOODBYE = 'Kuningiz yaxshi o‘tsin! 😊';

async function remindText(poll, o, missing, who = null) {
  const names = [];
  for (const ch of missing) names.push(ch.startsWith('@') ? ch : (await channelInfo(ch)).title);
  const many = names.length > 1;
  const title = esc(pollTitle(poll));
  const left = poll.deadline ? poll.deadline - Date.now() : 0;
  const head = poll.deadline
    ? `⏳ <b>Diqqat! «${title}» so‘rovnomasi tugashiga ${left < 3 * 864e5 ? 'atigi ' : ''}${fmtLeft(left)} qoldi!</b>`
    : `📢 <b>«${title}» so‘rovnomasi davom etmoqda!</b>`;
  return (
    `${greeting(who)}\n\n` +
    `${head}\n\n` +
    `Siz ${names.map((n) => `<b>${esc(n)}</b>`).join(', ')} kanal${many ? 'lar' : ''}idan chiqib ketganingiz uchun ` +
    `<b>${esc(poll.options[o] ?? '?')}</b> ga bergan ovozingiz hisobdan ayirildi.\n\n` +
    `🔄 Ovozingizni qaytarish oson: quyidagi tugma orqali kanal${many ? 'larga' : 'ga'} qayta a’zo bo‘ling — ` +
    'ovozingiz avtomatik ravishda o‘sha variantga qaytadi.\n\n' +
    '💪 O‘z tanlovingizni qo‘llab-quvvatlang — har bir ovoz muhim! Natijani aynan sizning ovozingiz hal qilishi mumkin.\n\n' +
    GOODBYE
  );
}

const remindable = (poll) => poll && !poll.closed && !isExpired(poll);

// Admin uchun: nechta odamga boradi + namuna xabar + «Yuborish» tugmasi
async function remindPreview(id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  if (!remindable(poll)) return { text: '🔒 Bu so‘rovnoma yakunlangan — eslatma yuborib bo‘lmaydi.' };
  const { targets, kicked, recent } = await remindTargets(poll);
  let text =
    `📨 <b>Chiqib ketganlarga eslatma — So‘rovnoma #${id}</b>\n\n` +
    `Ovozi ayirilgan va hali qaytmaganlar: <b>${targets.length}</b> kishiga yuboriladi.\n` +
    (recent ? `• oxirgi 12 soatda eslatma olganlar: ${recent} (yuborilmaydi)\n` : '') +
    (kicked ? `• adminlar chiqarib yuborganlar: ${kicked} (yuborilmaydi)\n` : '');
  if (!targets.length) return { text: text + '\nHozircha eslatma yuboradigan hech kim yo‘q.', markup: { inline_keyboard: [[{ text: '📊 Chiqib ketish statistikasi', callback_data: `ls:${id}` }]] } };
  const sample = await remindText(poll, targets[0].o, await pollChannels(poll), { n: targets[0].n });
  text +=
    '\n<b>Namuna xabar</b> (har kimga o‘zi chiqib ketgan kanallar va o‘z varianti yoziladi, ' +
    'ostida «📢 Kanalga qaytish» tugmalari bo‘ladi):\n\n' +
    `<blockquote>${sample}</blockquote>`;
  return {
    text,
    markup: {
      inline_keyboard: [
        [{ text: `📨 Yuborish (${targets.length} kishi)`, callback_data: `rms:${id}` }],
        [{ text: '❌ Bekor qilish', callback_data: `rmx:${id}` }],
      ],
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendReminders(q, id) {
  const ctx = { user: q.from, cbq: q };
  const poll = await db().get(pollKey(id));
  if (!remindable(poll)) return respond(ctx, '🔒 Bu so‘rovnoma yakunlangan — eslatma yuborib bo‘lmaydi.');
  // Ikki marta bosilsa yoki Telegram yangilikni qayta yuborsa — parallel yuborilmasin
  if (!(await db().set(`remind:lock:${id}`, 1, { nx: true, ex: 60 })))
    return answer(q, '⏳ Eslatmalar hozir yuborilmoqda, biroz kuting.', true);
  await answer(q, '📨 Yuborish boshlandi…').catch(() => {});
  await tg('editMessageText', {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text: '⏳ Eslatmalar yuborilmoqda…',
  }).catch(() => {});

  const started = Date.now();
  const { targets } = await remindTargets(poll);
  const stat = { sent: 0, blocked: 0, failed: 0, restored: 0, other: {} };
  let done = 0;
  // Har bir odam bo‘yicha natija: kimga yetib bordi, kimga yo‘q va nima uchun
  const log = (t, st, reason = null) =>
    db()
      .hset(remindLogKey(id), { [t.id]: { s: st, r: reason, t: Date.now(), n: t.n, u: t.u, o: t.o } })
      .catch(() => {});
  const one = async (t) => {
    let missing;
    try {
      missing = await missingChannels(t.id, await pollChannels(poll));
    } catch (e) {
      stat.failed++;
      await log(t, 'failed', String(e.message || '').slice(0, 120));
      return;
    }
    if (!missing.length) {
      // Allaqachon qaytgan, lekin ovozi tiklanmay qolgan — darhol tiklaymiz, xabar kerak emas
      const r = await restoreVotes({ id: t.id, first_name: t.n || '', username: t.u }, null, (p) => p.id === poll.id);
      if (r.restored.length) stat.restored++;
      await log(t, 'restored');
      return;
    }
    const text = await remindText(poll, t.o, missing, { n: t.n });
    const reply_markup = await subscribeMarkup(missing, 'rj', (x) => `📢 Kanalga qaytish — ${x}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await send(t.id, text, { reply_markup });
        stat.sent++;
        await db().hset(remindedKey(id), { [t.id]: Date.now() });
        await log(t, 'sent');
        return;
      } catch (e) {
        if (e.code === 429 && attempt === 0) {
          await sleep(Math.min(10, e.retryAfter || 3) * 1000);
          continue;
        }
        if (e.code === 403 || e.code === 400) {
          // Yetib bormadi (bloklagan, akkaunt o‘chirilgan, chat topilmadi) — sababi bilan saqlaymiz, qayta urinmaymiz
          const kind = undeliveredKind(e);
          if (kind === 'blocked') stat.blocked++;
          else stat.other[kind] = (stat.other[kind] || 0) + 1;
          await markUndelivered(t.id, e, t);
          await db().hset(remindedKey(id), { [t.id]: Date.now() });
          await log(t, kind, String(e.message || '').replace(/^\w+: /, '').slice(0, 120));
        } else {
          stat.failed++;
          await log(t, 'failed', String(e.message || '').slice(0, 120));
        }
        return;
      }
    }
    stat.failed++;
    await log(t, 'failed', 'Too Many Requests');
  };
  try {
    for (let i = 0; i < targets.length && Date.now() - started < REMIND_BUDGET; i += REMIND_PARALLEL) {
      const batch = targets.slice(i, i + REMIND_PARALLEL);
      await Promise.all(batch.map((t) => one(t).catch((e) => { console.error('remind:', e.message); stat.failed++; })));
      done += batch.length;
      await sleep(300); // Telegram cheklovi: sekundiga ~30 xabar
    }
  } finally {
    await db().del(`remind:lock:${id}`);
  }
  const rest = targets.length - done;
  const text =
    `📨 <b>Eslatma — So‘rovnoma #${id}</b>\n\n` +
    `✅ Yuborildi: <b>${stat.sent}</b>\n` +
    (stat.restored ? `♻️ Allaqachon qaytgan, ovozi tiklandi: <b>${stat.restored}</b>\n` : '') +
    (stat.blocked ? `🚫 Botni bloklagan: <b>${stat.blocked}</b>\n` : '') +
    Object.entries(stat.other)
      .map(([k, n]) => `${UNDELIVERED[k]}: <b>${n}</b>\n`)
      .join('') +
    (stat.failed ? `⚠️ Yuborilmadi (xatolik): <b>${stat.failed}</b>\n` : '') +
    (rest > 0 ? `\n⏸ Yana <b>${rest}</b> kishi qoldi — «Davom ettirish» ni bosing.` : '\nHammasiga yuborildi.');
  const kb = [];
  if (rest > 0 || stat.failed) kb.push([{ text: `▶️ Davom ettirish${rest > 0 ? ` (${rest})` : ''}`, callback_data: `rms:${id}` }]);
  kb.push([
    { text: '📋 Kimlarga yuborilmadi', callback_data: `rl:${id}:no:0` },
    { text: '✅ Kimlarga yuborildi', callback_data: `rl:${id}:ok:0` },
  ]);
  kb.push([{ text: '📊 Chiqib ketish statistikasi', callback_data: `ls:${id}` }]);
  return tg('editMessageText', {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: kb },
  }).catch((e) => console.error('remind report:', e.message));
}

// ───────────────────────── /bloklaganlar — botni bloklaganlar (faqat adminlar) ─────────────────────────

// Bloklash so‘rovnomaga emas, botga tegishli — shuning uchun umumiy ro‘yxat: uid → { r, c, t, n, u }
const BLOCKED = 'blocked';
const UNDELIVERED = {
  blocked: '🚫 Botni bloklagan',
  deleted: '💀 Akkaunti o‘chirilgan',
  notfound: '❔ Chat topilmadi',
  other: '⚠️ Boshqa sabab',
};
function undeliveredKind(e) {
  const d = String(e.message || '');
  if (/blocked by the user/i.test(d)) return 'blocked';
  if (/deactivated/i.test(d)) return 'deleted';
  if (/chat not found|PEER_ID_INVALID|user not found/i.test(d)) return 'notfound';
  return 'other';
}
async function markUndelivered(uid, e, who = {}) {
  await db().hset(BLOCKED, {
    [uid]: {
      k: undeliveredKind(e),
      r: String(e.message || '').replace(/^\w+: /, '').slice(0, 120),
      t: Date.now(),
      n: who.n || null,
      u: who.u || null,
    },
  });
}

// Shu so‘rovnomada ovoz bergan barcha odamlar (hozir faol va ovozi ayirilganlar) va ularning ismi
async function pollPeople(poll) {
  const voters = (await db().hgetall(votersKey(poll.id))) || {};
  const pending = (await db().hgetall(pendingKey(poll.id))) || {};
  const info = (await db().hgetall(infoKey(poll.id))) || {};
  const latest = {};
  for (const v of await leftOf(poll)) if (!(String(v.id) in latest)) latest[String(v.id)] = v;
  const people = new Map();
  for (const [uid, o] of Object.entries(voters)) people.set(uid, { id: Number(uid), o: Number(o), active: true });
  for (const [uid, o] of Object.entries(pending))
    if (!people.has(uid)) people.set(uid, { id: Number(uid), o: Number(o), active: false });
  for (const [uid, p] of people) {
    p.n = info[uid]?.n || latest[uid]?.n || null;
    p.u = info[uid]?.u || latest[uid]?.u || null;
  }
  return people;
}

async function latestPollId() {
  const ids = await db().lrange('polls', 0, 0);
  return ids?.length ? Number(ids[0]) : 0;
}

async function blockedView(id, page = 0) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  const people = await pollPeople(poll);
  const all = (await db().hgetall(BLOCKED)) || {};
  const list = Object.entries(all)
    .filter(([uid]) => people.has(uid))
    .map(([uid, b]) => ({ ...people.get(uid), ...b, n: people.get(uid).n || b.n, u: people.get(uid).u || b.u }))
    .sort((a, b) => b.t - a.t);
  const by = {};
  for (const v of list) by[v.k] = (by[v.k] || 0) + 1;
  const check = await db().get(`bcheck:${id}`);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const lines = list
    .slice(page * PAGE, (page + 1) * PAGE)
    .map(
      (v, k) =>
        `${page * PAGE + k + 1}. ${who(v.id, v.n, v.u)} — <b>${esc(poll.options[v.o] ?? '?')}</b>` +
        ` (${v.active ? 'ovozi faol' : 'ovozi ayirilgan'})\n      ${UNDELIVERED[v.k] || UNDELIVERED.other} · ${fmtDate(v.t)}`,
    );
  const text =
    `🚫 <b>So‘rovnoma #${id} — botga xabar yetib bormaydiganlar</b>\n` +
    `Ovoz berganlar: <b>${people.size}</b> · xabar yetib bormaydi: <b>${list.length}</b>\n` +
    Object.entries(by)
      .map(([k, n]) => `• ${UNDELIVERED[k] || UNDELIVERED.other}: <b>${n}</b>`)
      .join('\n') +
    (check?.at ? `\n🔎 Oxirgi tekshiruv: ${fmtDate(check.at)}` : '\n🔎 Hali tekshirilmagan') +
    '\n\n' +
    (lines.join('\n') ||
      'Ro‘yxat bo‘sh. Kim haqiqatan botni bloklaganini aniqlash uchun «🔎 Haqiqiy holatni tekshirish» ni bosing.') +
    '\n\n<i>Botni qayta ishga tushirgan (/start bosgan) foydalanuvchi ro‘yxatdan avtomatik chiqadi.</i>';
  return {
    text,
    markup: {
      inline_keyboard: [
        ...pager(`bl:${id}`, page, pages),
        [{ text: '🔎 Haqiqiy holatni tekshirish', callback_data: `bk:${id}` }],
        [{ text: '📋 Eslatma kimlarga yuborilmadi', callback_data: `rl:${id}:no:0` }],
        [{ text: '📊 Chiqib ketish statistikasi', callback_data: `ls:${id}` }],
      ],
    },
  };
}

// Haqiqiy tekshiruv: har bir ovoz berganga sendChatAction («yozmoqda…») yuboriladi — xabar qoldirmaydi.
// Bloklagan bo‘lsa Telegram 403 qaytaradi. Ko‘p odam bo‘lsa — «Davom ettirish»
async function checkBlocked(q, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return answer(q, '❗️ So‘rovnoma topilmadi.', true);
  if (!(await db().set(`bcheck:lock:${id}`, 1, { nx: true, ex: 60 })))
    return answer(q, '⏳ Tekshiruv davom etmoqda, biroz kuting.', true);
  await answer(q, '🔎 Tekshiruv boshlandi…').catch(() => {});
  await tg('editMessageText', {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text: '🔎 Tekshirilmoqda…',
  }).catch(() => {});
  const started = Date.now();
  const people = [...(await pollPeople(poll)).values()];
  // Oldingi (tugallanmagan) tekshiruvni davom ettiramiz: 1 soat ichida tekshirilganlar qayta tekshirilmaydi
  let state = await db().get(`bcheck:${id}`);
  if (!state || !state.at || Date.now() - state.at > 3600e3 || state.complete) state = { at: Date.now(), done: [] };
  const done = new Set(state.done.map(String));
  const todo = people.filter((p) => !done.has(String(p.id)));
  const res = { ok: 0, bad: 0 };
  const one = async (p) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await tg('sendChatAction', { chat_id: p.id, action: 'typing' });
        await db().hdel(BLOCKED, String(p.id));
        res.ok++;
        break;
      } catch (e) {
        if (e.code === 429 && attempt === 0) {
          await sleep(Math.min(10, e.retryAfter || 3) * 1000);
          continue;
        }
        if (e.code === 403 || e.code === 400) {
          await markUndelivered(p.id, e, p);
          res.bad++;
        }
        break;
      }
    }
    done.add(String(p.id));
  };
  try {
    for (let i = 0; i < todo.length && Date.now() - started < REMIND_BUDGET; i += 10) {
      await Promise.all(todo.slice(i, i + 10).map((p) => one(p).catch(() => {})));
      await sleep(250);
    }
  } finally {
    const rest = todo.filter((p) => !done.has(String(p.id))).length;
    await db().set(`bcheck:${id}`, { at: state.at, done: [...done], complete: rest === 0 }, { ex: 2 * 3600 });
    await db().del(`bcheck:lock:${id}`);
  }
  const rest = todo.filter((p) => !done.has(String(p.id))).length;
  const view = await blockedView(id, 0);
  const head =
    `🔎 Tekshirildi: <b>${res.ok + res.bad}</b> · xabar yetadi: <b>${res.ok}</b> · yetmaydi: <b>${res.bad}</b>` +
    (rest ? `\n⏸ Yana <b>${rest}</b> kishi qoldi — «Davom ettirish» ni bosing.` : '') +
    '\n\n';
  const kb = view.markup.inline_keyboard;
  if (rest) kb.unshift([{ text: `▶️ Davom ettirish (${rest})`, callback_data: `bk:${id}` }]);
  return tg('editMessageText', {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text: (head + view.text).slice(0, 4096),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: kb },
  }).catch((e) => console.error('bcheck report:', e.message));
}

// ───────────────────────── eslatma natijasi: kimga yuborildi / yuborilmadi ─────────────────────────

const REMIND_STATUS = {
  sent: '✅ Yuborildi',
  restored: '♻️ Allaqachon qaytgan — ovozi tiklandi',
  ...UNDELIVERED,
  failed: '⚠️ Xatolik (qayta urinib ko‘ring)',
  unknown: '❓ Eski yuborish — holati saqlanmagan',
};

// Barcha eslatma olganlar holati. Eski yuborishlar (holati yozilmagan) uchun — /bloklaganlar tekshiruvi natijasidan
async function remindLog(poll) {
  const logged = (await db().hgetall(remindLogKey(poll.id))) || {};
  const reminded = (await db().hgetall(remindedKey(poll.id))) || {};
  const blocked = (await db().hgetall(BLOCKED)) || {};
  const checked = await db().get(`bcheck:${poll.id}`);
  const checkedSet = new Set((checked?.done || []).map(String));
  const people = await pollPeople(poll);
  const rows = [];
  for (const uid of new Set([...Object.keys(logged), ...Object.keys(reminded)])) {
    const p = people.get(uid) || {};
    let r = logged[uid];
    if (!r) {
      const b = blocked[uid];
      const st = b ? b.k : checkedSet.has(uid) ? 'sent' : 'unknown';
      r = { s: st, r: b?.r || null, t: Number(reminded[uid]) || 0 };
    } else if (r.s === 'sent' && blocked[uid] && blocked[uid].t > r.t) {
      // Yuborilgandan keyin bloklagan — buni ham ko‘rsatamiz
      r = { ...r, late: blocked[uid].k };
    }
    rows.push({ id: Number(uid), o: r.o ?? p.o, n: p.n || r.n, u: p.u || r.u, active: p.active, ...r });
  }
  return rows.sort((a, b) => b.t - a.t);
}

async function remindLogView(id, mode = 'no', page = 0) {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  const rows = await remindLog(poll);
  const by = {};
  for (const r of rows) by[r.s] = (by[r.s] || 0) + 1;
  const okSet = new Set(['sent', 'restored']);
  const list = rows.filter((r) => (mode === 'ok' ? okSet.has(r.s) : !okSet.has(r.s)));
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const lines = list.slice(page * PAGE, (page + 1) * PAGE).map((r, k) => {
    const opt = poll.options[r.o] ?? '?';
    const status = REMIND_STATUS[r.s] || REMIND_STATUS.other;
    return (
      `${page * PAGE + k + 1}. ${who(r.id, r.n, r.u)} — <b>${esc(opt)}</b>\n` +
      `      ${status}${r.r && mode !== 'ok' ? ` (${esc(r.r)})` : ''}${r.t ? ` · ${fmtDate(r.t)}` : ''}` +
      (r.late ? `\n      ↳ keyin: ${UNDELIVERED[r.late] || UNDELIVERED.other}` : '')
    );
  });
  const summary = Object.entries(by)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `• ${REMIND_STATUS[k] || k}: <b>${n}</b>`)
    .join('\n');
  const text =
    (mode === 'ok'
      ? `✅ <b>So‘rovnoma #${id} — eslatma kimlarga yetib bordi</b>\n`
      : `📋 <b>So‘rovnoma #${id} — eslatma kimlarga yuborilmadi</b>\n`) +
    `Jami eslatma yuborilganlar: <b>${rows.length}</b> kishi\n` +
    (summary ? summary + '\n' : '') +
    '\n' +
    (lines.join('\n') || (mode === 'ok' ? 'Hali hech kimga yuborilmagan.' : 'Hammaga yetib bordi 🎉')) +
    (by.unknown
      ? '\n\n<i>❓ — eski yuborishda natija saqlanmagan. Aniqlash uchun «🔎 Tekshirish» ni bosing: ' +
        'kim botni bloklagani aniqlanadi (odamlarga xabar bormaydi).</i>'
      : '');
  return {
    text,
    markup: {
      inline_keyboard: [
        ...pager(`rl:${id}:${mode}`, page, pages),
        [
          { text: `${mode === 'no' ? '• ' : ''}📋 Yuborilmadi${mode === 'no' ? ' •' : ''}`, callback_data: `rl:${id}:no:0` },
          { text: `${mode === 'ok' ? '• ' : ''}✅ Yuborildi${mode === 'ok' ? ' •' : ''}`, callback_data: `rl:${id}:ok:0` },
        ],
        [
          { text: '🔎 Tekshirish', callback_data: `bk:${id}` },
          { text: '📄 Excel (CSV)', callback_data: `rlc:${id}` },
        ],
      ],
    },
  };
}

async function sendRemindCsv(uid, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return send(uid, '❗️ So‘rovnoma topilmadi.');
  const rows = await remindLog(poll);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const out = [['№', 'Telegram ID', 'Ism', 'Username', 'Variant', 'Holat', 'Sabab', 'Vaqt']];
  rows.forEach((r, k) =>
    out.push([
      k + 1,
      r.id,
      r.n || '',
      r.u ? `@${r.u}` : '',
      poll.options[r.o] ?? '',
      stripHtml(REMIND_STATUS[r.s] || r.s),
      r.r || '',
      r.t ? fmtDate(r.t) : '',
    ]),
  );
  const csv = '\ufeff' + out.map((r) => r.map(cell).join(';')).join('\r\n');
  return tgUpload(
    'sendDocument',
    { chat_id: uid, caption: `📄 So‘rovnoma #${id} — eslatma natijasi (${rows.length} kishi)` },
    'document',
    `sorovnoma_${id}_eslatma.csv`,
    csv,
  );
}

async function yuborilmadiCommand(m, args) {
  const id = Number(args[0]) || (await latestPollId());
  if (!id) return send(m.from.id, 'Hali so‘rovnomalar yo‘q.');
  const view = await remindLogView(id, 'no', 0);
  return respond({ user: m.from }, view.text, view.markup);
}

async function bloklaganlarCommand(m, args) {
  const id = Number(args[0]) || (await latestPollId());
  if (!id) return send(m.from.id, 'Hali so‘rovnomalar yo‘q.');
  const view = await blockedView(id, 0);
  return respond({ user: m.from }, view.text, view.markup);
}

async function eslatmaCommand(m, args) {
  const ctx = { user: m.from };
  let id = Number(args[0]) || 0;
  if (!id) {
    const open = [];
    for (const pid of await db().lrange('polls', 0, 49)) {
      const poll = await db().get(pollKey(pid));
      if (remindable(poll)) open.push(poll);
    }
    if (!open.length) return send(m.from.id, 'Hozir faol so‘rovnoma yo‘q.');
    if (open.length > 1) {
      const kb = open.slice(0, 10).map((p) => [{ text: `#${p.id} ${pollTitle(p).slice(0, 40)}`, callback_data: `rmp:${p.id}` }]);
      return send(m.from.id, '📨 Qaysi so‘rovnoma bo‘yicha eslatma yuboramiz?', { reply_markup: { inline_keyboard: kb } });
    }
    id = open[0].id;
  }
  const view = await remindPreview(id);
  return respond(ctx, view.text, view.markup);
}

async function chiqqanlarCommand(m, args) {
  let id = Number(args[0]) || 0;
  if (!id) {
    const ids = await db().lrange('polls', 0, 49);
    if (ids.length === 1) id = Number(ids[0]);
  }
  const view = await leftStatsView(id);
  return respond({ user: m.from }, view.text, view.markup);
}

// mode: 'left' — kanaldan chiqib ketib, ovozi ayirilganlar; 'back' — qaytib, ovozi tiklanganlar
async function leftView(id, page = 0, mode = 'left') {
  const poll = await db().get(pollKey(id));
  if (!poll) return { text: '❗️ So‘rovnoma topilmadi.' };
  const all = await leftOf(poll); // eng yangisi yuqorida (lpush)
  const list = all.filter((v) => (mode === 'back' ? v.type === 'restore' : v.type !== 'restore'));
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const lines = list
    .slice(page * PAGE, (page + 1) * PAGE)
    .map((v, k) =>
      mode === 'back'
        ? `${page * PAGE + k + 1}. ${who(v.id, v.n, v.u)} — <b>${esc(poll.options[v.o] ?? '?')}</b> ovozi tiklandi\n` +
          `      ✅ ${esc(v.ch)} kanaliga qayta a’zo bo‘ldi · ${fmtDate(v.t)}`
        : `${page * PAGE + k + 1}. ${who(v.id, v.n, v.u)} — <b>${esc(poll.options[v.o] ?? '?')}</b> ovozi ayirildi\n` +
          `      🚪 ${esc(v.ch)} kanalidan ${v.st === 'kicked' ? 'chiqarib yuborildi' : 'chiqdi'} · ${fmtDate(v.t)}`,
    );
  const nowRemoved = sumOf(await db().hgetall(leftKey(id)));
  const text =
    mode === 'back'
      ? `♻️ <b>So‘rovnoma #${id} — kanalga qaytganlar</b>\n` +
        `Qaytib, ovozi tiklanganlar: <b>${list.length}</b>\n\n` +
        (lines.join('\n') || 'Hali hech kim qaytmagan.')
      : `🚪 <b>So‘rovnoma #${id} — kanaldan chiqib ketganlar</b>\n` +
        `Jami chiqib ketish: <b>${list.length}</b> · hozir ham ayirilgan: <b>${nowRemoved}</b>\n\n` +
        (lines.join('\n') || 'Hali hech kim chiqib ketmagan.');
  return {
    text,
    markup: {
      inline_keyboard: [
        ...pager(`${mode === 'back' ? 'rt' : 'lf'}:${id}`, page, pages),
        ...(await listNav(poll, mode)),
      ],
    },
  };
}

// To‘liq ro‘yxat fayli: Excel’da ochiladi (UTF-8 BOM, ; ajratgich)
async function sendCsv(uid, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return send(uid, '❗️ So‘rovnoma topilmadi.');
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [
    ['№', 'Telegram ID', 'Ism', 'Username', 'Variant', 'Ovoz bergan vaqt', 'Holat', 'Kanal', 'Hodisa vaqti'],
  ];
  let k = 0;
  const voters = await votersOf(poll);
  await fillNames(id, voters, { limit: 2000 });
  for (const v of voters) {
    rows.push([++k, v.id, v.n || '', v.u ? `@${v.u}` : '', poll.options[v.o], v.t ? fmtDate(v.t) : '', 'faol', '', '']);
  }
  for (const v of await leftOf(poll)) {
    rows.push([
      ++k,
      v.id,
      v.n || '',
      v.u ? `@${v.u}` : '',
      poll.options[v.o],
      v.vt ? fmtDate(v.vt) : '',
      v.type === 'restore'
        ? 'tiklandi (kanalga qaytdi)'
        : v.st === 'kicked'
          ? 'ayirildi (chiqarib yuborilgan)'
          : 'ayirildi (kanaldan chiqqan)',
      v.ch,
      fmtDate(v.t),
    ]);
  }
  const csv = '﻿' + rows.map((r) => r.map(cell).join(';')).join('\r\n');
  return tgUpload(
    'sendDocument',
    { chat_id: uid, caption: `📄 So‘rovnoma #${id} — to‘liq ro‘yxat (${k} ta yozuv)` },
    'document',
    `sorovnoma_${id}_royxat.csv`,
    csv,
  );
}

async function royxatCommand(m, args) {
  const ctx = { user: m.from };
  const id = Number(args[0]);
  if (id) {
    const view = await votersView(id, Number(args[1]) || 0, 0);
    return respond(ctx, view.text, view.markup);
  }
  const ids = await db().lrange('polls', 0, 19);
  const polls = [];
  for (const pid of ids) {
    const poll = await db().get(pollKey(pid));
    if (poll) polls.push(poll);
  }
  if (!polls.length) return send(m.from.id, 'Hali so‘rovnomalar yo‘q.');
  if (polls.length === 1) {
    const view = await votersView(polls[0].id);
    return respond(ctx, view.text, view.markup);
  }
  const kb = polls.map((p) => [
    {
      text: `#${p.id} ${p.closed ? '🔒' : '🟢'} ${(p.text || '').split('\n')[0].slice(0, 40)}`,
      callback_data: `vt:${p.id}:0:0`,
    },
  ]);
  return send(m.from.id, '👥 Qaysi so‘rovnoma ro‘yxatini ko‘ramiz?', { reply_markup: { inline_keyboard: kb } });
}

export async function handleUpdate(update) {
  await sweepExpired().catch((e) => console.error('sweep:', e.message));
  // Botga yozdi yoki tugma bosdi — demak bloklamagan
  const from = update.message?.chat?.type === 'private' ? update.message.from : update.callback_query?.from;
  if (from) await db().hdel(BLOCKED, String(from.id)).catch(() => {});
  if (update.message) return onMessage(update.message);
  if (update.chat_member) return onChatMember(update.chat_member);
  if (update.callback_query) return onCallback(update.callback_query);
}
