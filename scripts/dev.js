// Lokal sinov: webhook o‘rniga long polling. Ishga tushirish: npm run dev
import { tg } from '../lib/telegram.js';
import { handleUpdate } from '../lib/bot.js';

await tg('deleteWebhook');
const me = await tg('getMe');
console.log(`@${me.username} ishga tushdi (polling). To‘xtatish: Ctrl+C`);
console.log('Eslatma: Vercelga qaytgach /api/setup ni qayta oching, webhook o‘chirildi.');

let offset = 0;
for (;;) {
  try {
    const updates = await tg('getUpdates', {
      offset,
      timeout: 30,
      allowed_updates: ['message', 'callback_query', 'chat_member'],
    });
    for (const u of updates) {
      offset = u.update_id + 1;
      await handleUpdate(u).catch((e) => console.error(e));
    }
  } catch (e) {
    console.error(e.message);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
