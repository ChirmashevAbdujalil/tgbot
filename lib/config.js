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
  // Kanallar tartibi: avval asosiy kanal, keyin qolganlari (start va obuna ro‘yxatlarida shu tartibda chiqadi).
  // Takrorlanmasin: @Kanal va @kanal bir xil hisoblanadi
  const seen = new Set();
  const channels = [postChannel, ...required].filter((ch) => {
    const key = ch.toLowerCase();
    if (!ch || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    token: process.env.BOT_TOKEN,
    // So‘rovnoma yarata oladigan foydalanuvchilar ID lari
    admins: list(process.env.ADMIN_IDS).map(Number),
    // Asosiy kanal: so‘rovnomalar shu yerga joylanadi va ovoz berish uchun shu kanalga a’zolik shart
    postChannel,
    // Botdan foydalanish (/start) uchun a’zo bo‘lish shart bo‘lgan kanallar: asosiy kanal + REQUIRED_CHANNELS
    gateChannels: channels,
    // Ovoz berish uchun ham xuddi shu kanallar (asosiy kanal birinchi)
    voteChannels: channels,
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
