import { tg } from '../lib/telegram.js';
import { cfg } from '../lib/config.js';
import { hasRedis } from '../lib/db.js';

// Bir martalik sozlash: https://<loyiha>.vercel.app/api/setup?secret=<WEBHOOK_SECRET>
// Webhook ni o‘rnatadi, buyruqlar menyusini qo‘yadi va sozlamalarni tekshiradi.
export default async function handler(req, res) {
  const c = cfg();
  const url = new URL(req.url, 'http://x');
  if (!c.secret || url.searchParams.get('secret') !== c.secret) {
    return res.status(401).json({ ok: false, error: 'WEBHOOK_SECRET o‘rnatilmagan yoki ?secret= noto‘g‘ri' });
  }

  const report = { ok: true, checks: {} };
  const check = (name, ok, info) => {
    report.checks[name] = ok ? `✅ ${info ?? ''}`.trim() : `❌ ${info ?? ''}`.trim();
    if (!ok) report.ok = false;
  };

  check('BOT_TOKEN', !!c.token);
  check('ADMIN_IDS', c.admins.length > 0, c.admins.join(', ') || 'kamida bitta admin ID kiriting');
  const fromRequired = !(process.env.POST_CHANNEL || process.env.POST_CHANNELS || '').trim() && c.postChannel;
  check(
    'POST_CHANNEL',
    !!c.postChannel,
    fromRequired
      ? `${c.postChannel} (REQUIRED_CHANNELS dan olindi)`
      : c.postChannel || 'kanalni kiriting, masalan @kanal',
  );
  // Tashxis uchun: nomida CHANNEL bor o‘zgaruvchilar (faqat nomlari, qiymatlari emas)
  report.channel_vars = Object.keys(process.env).filter((k) => /CHAN/i.test(k));
  report.environment = process.env.VERCEL_ENV || 'local';
  check('Redis', hasRedis(), hasRedis() ? 'ulangan' : 'Upstash Redis ni ulang');
  if (!c.token) return res.status(200).json(report);

  try {
    const me = await tg('getMe');
    check('bot', true, `@${me.username}`);

    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const hook = `https://${host}/api/webhook`;
    await tg('setWebhook', {
      url: hook,
      secret_token: c.secret,
      allowed_updates: ['message', 'callback_query', 'chat_member'],
    });
    check('webhook', true, hook);

    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Boshlash' }] });
    const adminCommands = [
      { command: 'new', description: 'Yangi so‘rovnoma' },
      { command: 'stats', description: 'Umumiy statistika' },
      { command: 'results', description: 'So‘rovnoma statistikasi: /results ID' },
      { command: 'target', description: 'Reja: /target ID 130' },
      { command: 'deadline', description: 'Muddat: /deadline ID 25.12.2026 18:00' },
      { command: 'close', description: 'Yakunlash: /close ID' },
      { command: 'open', description: 'Qayta ochish: /open ID' },
      { command: 'cancel', description: 'Bekor qilish' },
    ];
    for (const id of c.admins) {
      await tg('setMyCommands', { commands: adminCommands, scope: { type: 'chat', chat_id: id } }).catch(() => {});
    }

    // Bot har bir kanalda admin bo‘lishi shart (post joylash va a’zolikni tekshirish uchun)
    const channels = [...new Set([c.postChannel, ...c.gateChannels].filter(Boolean))];
    for (const ch of channels) {
      try {
        const m = await tg('getChatMember', { chat_id: ch, user_id: me.id });
        check(
          `kanal ${ch}`,
          m.status === 'administrator',
          m.status === 'administrator' ? 'bot admin' : `bot admin emas (${m.status})`,
        );
      } catch (e) {
        check(`kanal ${ch}`, false, e.message);
      }
    }
  } catch (e) {
    check('telegram', false, e.message);
  }

  res.status(200).json(report);
}
