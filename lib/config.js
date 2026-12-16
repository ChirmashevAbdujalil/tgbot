// Barcha sozlamalar environment o‘zgaruvchilaridan olinadi (Vercel → Settings → Environment Variables).
const list = (v) =>
  (v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function cfg() {
  const required = list(process.env.REQUIRED_CHANNELS);
  // POST_CHANNEL ko‘rsatilmasa — REQUIRED_CHANNELS dagi birinchi kanal asosiy kanal bo‘ladi
  const postChannel = (process.env.POST_CHANNEL || process.env.POST_CHANNELS || '').trim() || required[0] || '';
  const gate = required.length ? required : postChannel ? [postChannel] : [];
  return {
    token: process.env.BOT_TOKEN,
    // So‘rovnoma yarata oladigan foydalanuvchilar ID lari
    admins: list(process.env.ADMIN_IDS).map(Number),
    // Asosiy kanal: so‘rovnomalar shu yerga joylanadi va ovoz berish uchun shu kanalga a’zolik shart
    postChannel,
    // Botdan umuman foydalanish uchun a’zo bo‘lish shart bo‘lgan kanal(lar).
    // Ko‘rsatilmasa — asosiy kanal (POST_CHANNEL) ishlatiladi
    gateChannels: gate,
    // Ovoz berish uchun: umumiy kanallar + asosiy kanal
    voteChannels: [...new Set([...gate, postChannel].filter(Boolean))],
    // Tugmalarda ovozlar sonini ko‘rsatish
    showCounts: process.env.SHOW_COUNTS !== 'false',
    // Eng ko‘p ovoz olgan nechta variant medal va rang bilan ajratilsin (0–3, standart 3)
    // Reja bo‘yicha ranglar: bajarilish foizi shundan yuqori bo‘lsa — yashil / ko‘k, past bo‘lsa — qizil
    planGreen: Number(process.env.PLAN_GREEN) || 100,
    planBlue: Number(process.env.PLAN_BLUE) || 50,
    highlightTop: Math.min(3, Math.max(0, Number(process.env.HIGHLIGHT_TOP || 3) || 0)),
    secret: process.env.WEBHOOK_SECRET,
  };
}

export const isAdmin = (id) => cfg().admins.includes(Number(id));
