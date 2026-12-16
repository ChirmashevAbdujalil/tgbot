import { tg } from './telegram.js';
import { db } from './db.js';
import { cfg, isAdmin } from './config.js';

const MAX_OPTIONS = 20;
const MAX_OPTION_LEN = 60;
const STATE_TTL = 60 * 60; // so‘rovnoma yaratish jarayoni 1 soat saqlanadi

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const stateKey = (uid) => `state:${uid}`;
const pollKey = (id) => `poll:${id}`;
const countsKey = (id) => `poll:${id}:counts`;
const votersKey = (id) => `poll:${id}:voters`;

// ───────────────────────── yordamchi funksiyalar ─────────────────────────

function send(chatId, text, extra = {}) {
  return tg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...extra,
  });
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

async function getCounts(id) {
  return (await db().hgetall(countsKey(id))) || {};
}

// Kanal postidagi tugmalar: har bir variant botga yo‘naltiradi (deep link)
async function pollKeyboard(poll, counts) {
  counts = counts || (await getCounts(poll.id));
  const username = await botUsername();
  const show = cfg().showCounts || poll.closed;
  const rows = poll.options.map((opt, i) => {
    const text = show ? `${opt} — ${Number(counts[i] || 0)}` : opt;
    if (poll.closed) return [{ text, callback_data: 'closed' }];
    return [{ text, url: `https://t.me/${username}?start=v${poll.id}_${i}` }];
  });
  if (poll.closed) rows.push([{ text: '🔒 Ovoz berish yakunlangan', callback_data: 'closed' }]);
  return { inline_keyboard: rows };
}

// Ovozdan keyin kanal postidagi sonlarni yangilash
async function refreshPost(poll) {
  if (!poll.messageId) return;
  try {
    await tg('editMessageReplyMarkup', {
      chat_id: poll.chatId,
      message_id: poll.messageId,
      reply_markup: await pollKeyboard(poll),
    });
  } catch (e) {
    // "message is not modified" yoki juda ko‘p so‘rov (429) — keyingi ovozda yangilanadi
    if (!/not modified/.test(e.message)) console.error('refreshPost:', e.message);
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
async function subscribeMarkup(channels, callbackData) {
  const rows = [];
  for (const ch of channels) {
    const info = await channelInfo(ch);
    if (info.link) rows.push([{ text: `➕ ${info.title}`, url: info.link }]);
  }
  rows.push([{ text: '✅ A’zo bo‘ldim — tekshirish', callback_data: callbackData }]);
  return { inline_keyboard: rows };
}

// ───────────────────────── umumiy kirish (majburiy a’zolik) ─────────────────────────

const GATE_TEXT = (n) =>
  `🔐 Botdan foydalanish uchun avval quyidagi kanal${n > 1 ? 'lar' : ''}ga a’zo bo‘ling.\n\n` +
  'A’zo bo‘lgach, «✅ A’zo bo‘ldim — tekshirish» tugmasini bosing.';

async function welcome(ctx) {
  const info = cfg().postChannel ? await channelInfo(cfg().postChannel) : null;
  const markup = info?.link ? { inline_keyboard: [[{ text: `📢 ${info.title}`, url: info.link }]] } : undefined;
  return respond(ctx, USER_HELLO, markup);
}

// Oddiy foydalanuvchi botga yozganda: umumiy kanal(lar)ga a’zo bo‘lmasa — bot ishlamaydi
async function gate(ctx) {
  let missing;
  try {
    missing = await missingChannels(ctx.user.id, cfg().gateChannels);
  } catch (e) {
    console.error('getChatMember:', e.message, '— bot kanalda admin ekanini tekshiring');
    return respond(ctx, '⚠️ A’zolikni tekshirib bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.');
  }
  if (!missing.length) return welcome(ctx);
  if (ctx.cbq) return answer(ctx.cbq, '❌ Siz hali barcha kanallarga a’zo bo‘lmagansiz!', true);
  return send(ctx.user.id, GATE_TEXT(missing.length), { reply_markup: await subscribeMarkup(missing, 'gate') });
}

// ───────────────────────── ovoz berish ─────────────────────────

async function tryVote(ctx, pollId, idx) {
  const { user } = ctx;
  const poll = await db().get(pollKey(pollId));
  if (!poll || !Number.isInteger(idx) || idx < 0 || idx >= poll.options.length) {
    return respond(ctx, '❗️ So‘rovnoma topilmadi.');
  }
  if (poll.closed) return respond(ctx, '🔒 Bu so‘rovnomada ovoz berish yakunlangan.', backMarkup(poll));

  const prev = await db().hget(votersKey(pollId), String(user.id));
  if (prev !== null && prev !== undefined) {
    return respond(
      ctx,
      `ℹ️ Siz bu so‘rovnomada allaqachon ovoz bergansiz.\n\nSizning tanlovingiz: <b>${esc(poll.options[Number(prev)])}</b>`,
      backMarkup(poll)
    );
  }

  let missing;
  try {
    // Ovoz berish uchun: umumiy majburiy kanallar + asosiy kanal
    missing = await missingChannels(user.id, cfg().voteChannels);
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
      { reply_markup: await subscribeMarkup(missing, `chk:${pollId}:${idx}`) }
    );
  }

  // hsetnx — bir foydalanuvchi faqat bir marta ovoz bera oladi (bir vaqtda bosilsa ham)
  const added = await db().hsetnx(votersKey(pollId), String(user.id), idx);
  if (!added) {
    const p = await db().hget(votersKey(pollId), String(user.id));
    return respond(
      ctx,
      `ℹ️ Siz bu so‘rovnomada allaqachon ovoz bergansiz.\n\nSizning tanlovingiz: <b>${esc(poll.options[Number(p)])}</b>`,
      backMarkup(poll)
    );
  }
  await db().hincrby(countsKey(pollId), String(idx), 1);
  await refreshPost(poll);
  return respond(
    ctx,
    `✅ Ovozingiz qabul qilindi!\n\nSiz tanlagan variant: <b>${esc(poll.options[idx])}</b>`,
    backMarkup(poll)
  );
}

// ───────────────────────── admin: so‘rovnoma yaratish ─────────────────────────

const ADMIN_HELP =
  '👋 <b>So‘rovnoma boti</b>\n\n' +
  '/new — yangi so‘rovnoma yaratish\n' +
  '/polls — oxirgi so‘rovnomalar\n' +
  '/results <i>ID</i> — natijalar\n' +
  '/close <i>ID</i> — ovoz berishni yakunlash\n' +
  '/open <i>ID</i> — ovoz berishni qayta ochish\n' +
  '/cancel — joriy amalni bekor qilish';

const USER_HELLO =
  '✅ Assalomu alaykum! Botdan foydalanishingiz mumkin.\n\n' +
  'Ovoz berish uchun asosiy kanaldagi so‘rovnoma postidan o‘zingiz tanlagan variant tugmasini bosing.';

const OPTIONS_PROMPT =
  '📝 Endi <b>variantlarni</b> yuboring — har birini <b>yangi qatordan</b>:\n\n' +
  '<code>1-variant\n2-variant\n3-variant</code>';

async function saveState(uid, st) {
  await db().set(stateKey(uid), st, { ex: STATE_TTL });
}

async function wizard(m, st) {
  const uid = m.from.id;

  if (st.step === 'photo') {
    if (!m.photo) return send(uid, '🖼 Iltimos, so‘rovnoma uchun <b>rasm</b> yuboring (bekor qilish: /cancel).');
    st.photo = m.photo[m.photo.length - 1].file_id;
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
    if (m.text.length > 1024) {
      return send(uid, `❗️ Matn juda uzun (${m.text.length} belgi). Rasm ostidagi matn 1024 belgidan oshmasligi kerak.`);
    }
    st.text = m.text;
    st.entities = m.entities || [];
    st.step = 'options';
    await saveState(uid, st);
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
    st.step = 'confirm';
    await saveState(uid, st);
    await tg('sendPhoto', {
      chat_id: uid,
      photo: st.photo,
      caption: st.text,
      caption_entities: st.entities,
      reply_markup: { inline_keyboard: options.map((o) => [{ text: o, callback_data: 'noop' }]) },
    });
    return send(uid, `👆 Post shunday ko‘rinadi.\n\nKanalga joylaymizmi? (<code>${esc(cfg().postChannel)}</code>)`, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Joylash', callback_data: 'pub' },
            { text: '❌ Bekor qilish', callback_data: 'cancel' },
          ],
        ],
      },
    });
  }

  if (st.step === 'confirm') return send(uid, 'Yuqoridagi «✅ Joylash» yoki «❌ Bekor qilish» tugmasini bosing.');
}

async function publish(q) {
  const uid = q.from.id;
  // getdel — tugma ikki marta bosilsa ham post bir marta joylanadi
  const st = await db().getdel(stateKey(uid));
  if (!st || st.step !== 'confirm') return answer(q, 'Bu amal eskirgan. /new bilan qaytadan boshlang.', true);

  const id = await db().incr('poll:seq');
  const poll = {
    id,
    photo: st.photo,
    text: st.text,
    entities: st.entities,
    options: st.options,
    closed: false,
    createdBy: uid,
    createdAt: Date.now(),
  };
  try {
    const msg = await tg('sendPhoto', {
      chat_id: cfg().postChannel,
      photo: poll.photo,
      caption: poll.text,
      caption_entities: poll.entities,
      reply_markup: await pollKeyboard(poll, {}),
    });
    poll.chatId = msg.chat.id;
    poll.chatUsername = msg.chat.username || null;
    poll.messageId = msg.message_id;
  } catch (e) {
    await saveState(uid, st);
    await answer(q, 'Xatolik!');
    return send(
      uid,
      `❌ Kanalga joylab bo‘lmadi:\n<code>${esc(e.message)}</code>\n\n` +
        'Bot kanalga <b>admin</b> qilinganini va POST_CHANNEL to‘g‘ri yozilganini tekshirib, «✅ Joylash» ni qayta bosing.'
    );
  }
  await db().set(pollKey(id), poll);
  await db().lpush('polls', id);
  await respond(
    { user: q.from, cbq: q },
    `✅ So‘rovnoma <b>#${id}</b> kanalga joylandi.\n\nNatijalar: /results ${id}`,
    backMarkup(poll)
  );
}

// ───────────────────────── admin: boshqaruv ─────────────────────────

async function listPolls(uid) {
  const ids = await db().lrange('polls', 0, 9);
  if (!ids.length) return send(uid, 'Hali so‘rovnomalar yo‘q. Yaratish: /new');
  const lines = [];
  for (const id of ids) {
    const poll = await db().get(pollKey(id));
    if (!poll) continue;
    const counts = await getCounts(id);
    const total = Object.values(counts).reduce((a, b) => a + Number(b), 0);
    const title = (poll.text || '').split('\n')[0].slice(0, 40);
    lines.push(`<b>#${id}</b> ${poll.closed ? '🔒' : '🟢'} ${esc(title)} — ${total} ta ovoz`);
  }
  return send(uid, `📊 <b>Oxirgi so‘rovnomalar</b>\n\n${lines.join('\n')}\n\nBatafsil: /results <i>ID</i>`);
}

async function showResults(uid, id) {
  const poll = await db().get(pollKey(id));
  if (!poll) return send(uid, '❗️ So‘rovnoma topilmadi. Masalan: /results 1');
  const counts = await getCounts(id);
  const total = poll.options.reduce((a, _, i) => a + Number(counts[i] || 0), 0);
  const lines = poll.options.map((opt, i) => {
    const n = Number(counts[i] || 0);
    const pct = total ? Math.round((n * 100) / total) : 0;
    const bar = '▓'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    return `<b>${esc(opt)}</b>\n${bar} ${n} ta (${pct}%)`;
  });
  return send(
    uid,
    `📊 <b>So‘rovnoma #${id}</b> ${poll.closed ? '🔒 yakunlangan' : '🟢 faol'}\n\n${lines.join('\n\n')}\n\nJami: <b>${total}</b> ta ovoz`,
    { reply_markup: backMarkup(poll) }
  );
}

async function setClosed(uid, id, closed) {
  const poll = await db().get(pollKey(id));
  if (!poll) return send(uid, `❗️ So‘rovnoma topilmadi. Masalan: /${closed ? 'close' : 'open'} 1`);
  poll.closed = closed;
  await db().set(pollKey(id), poll);
  await refreshPost(poll);
  return send(uid, closed ? `🔒 So‘rovnoma #${id} yakunlandi.` : `🟢 So‘rovnoma #${id} qayta ochildi.`);
}

// ───────────────────────── update router ─────────────────────────

async function onMessage(m) {
  if (m.chat.type !== 'private' || !m.from) return;
  const uid = m.from.id;
  const text = (m.text || '').trim();
  const [cmdRaw = '', arg] = text.split(/\s+/);
  const cmd = cmdRaw.startsWith('/') ? cmdRaw.split('@')[0].toLowerCase() : '';

  if (cmd === '/start') {
    const p = /^v(\d+)_(\d+)$/.exec(arg || '');
    if (p) return tryVote({ user: m.from }, Number(p[1]), Number(p[2]));
    return isAdmin(uid) ? send(uid, ADMIN_HELP) : gate({ user: m.from });
  }

  // Oddiy foydalanuvchi: har qanday xabarda majburiy a’zolik tekshiriladi
  if (!isAdmin(uid)) return gate({ user: m.from });

  switch (cmd) {
    case '/new':
      await saveState(uid, { step: 'photo' });
      return send(uid, '🖼 So‘rovnoma uchun <b>rasm</b> yuboring.\n\nRasm ostiga matn (caption) ham yozishingiz mumkin.');
    case '/cancel':
      await db().del(stateKey(uid));
      return send(uid, '❌ Bekor qilindi.');
    case '/polls':
      return listPolls(uid);
    case '/results':
      return showResults(uid, Number(arg));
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
  if (data.startsWith('chk:')) {
    const [, pollId, idx] = data.split(':');
    return tryVote({ user: q.from, cbq: q }, Number(pollId), Number(idx));
  }
  if (!isAdmin(q.from.id)) return answer(q);
  if (data === 'pub') return publish(q);
  if (data === 'cancel') {
    await db().del(stateKey(q.from.id));
    return respond({ user: q.from, cbq: q }, '❌ Bekor qilindi.');
  }
  return answer(q);
}

export async function handleUpdate(update) {
  if (update.message) return onMessage(update.message);
  if (update.callback_query) return onCallback(update.callback_query);
}
