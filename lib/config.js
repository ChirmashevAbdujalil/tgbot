// Barcha sozlamalar environment o‘zgaruvchilaridan olinadi (Vercel → Settings → Environment Variables).
const list = (v) =>
  (v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function cfg() {
  const postChannel = (process.env.POST_CHANNEL || '').trim();
  const required = list(process.env.REQUIRED_CHANNELS);
  return {
    token: process.env.BOT_TOKEN,
    // So‘rovnoma yarata oladigan foydalanuvchilar ID lari
    admins: list(process.env.ADMIN_IDS).map(Number),
    // So‘rovnoma joylanadigan kanal
    postChannel,
    // A’zolik tekshiriladigan kanal(lar). Ko‘rsatilmasa — POST_CHANNEL tekshiriladi
    requiredChannels: required.length ? required : postChannel ? [postChannel] : [],
    // Tugmalarda ovozlar sonini ko‘rsatish
    showCounts: process.env.SHOW_COUNTS !== 'false',
    secret: process.env.WEBHOOK_SECRET,
  };
}

export const isAdmin = (id) => cfg().admins.includes(Number(id));
