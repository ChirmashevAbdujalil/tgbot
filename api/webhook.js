import { handleUpdate } from '../lib/bot.js';

// Telegram har bir yangilikni (xabar, tugma bosilishi) shu manzilga yuboradi.
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).send('Bot ishlayapti ✅');

  const secret = process.env.WEBHOOK_SECRET;
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) {
    return res.status(401).send('unauthorized');
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    await handleUpdate(update);
  } catch (e) {
    // Har doim 200 qaytaramiz, aks holda Telegram shu yangilikni qayta-qayta yuboradi
    console.error('update error:', e);
  }
  res.status(200).json({ ok: true });
}
