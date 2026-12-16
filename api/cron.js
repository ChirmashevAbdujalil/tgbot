import { sweepExpired } from '../lib/bot.js';

// Muddati tugagan so‘rovnomalarni darhol yopish uchun (ixtiyoriy).
// Tashqi cron xizmati (masalan cron-job.org) har 5 daqiqada chaqirishi mumkin:
//   https://<loyiha>.vercel.app/api/cron?secret=<WEBHOOK_SECRET>
export default async function handler(req, res) {
  const secret = process.env.WEBHOOK_SECRET;
  const url = new URL(req.url, 'http://x');
  const auth = req.headers.authorization;
  const ok =
    secret && (url.searchParams.get('secret') === secret || auth === `Bearer ${process.env.CRON_SECRET || secret}`);
  if (!ok) return res.status(401).json({ ok: false });
  const closed = await sweepExpired(true);
  res.status(200).json({ ok: true, closed });
}
