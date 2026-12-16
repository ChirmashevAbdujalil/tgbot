// Vaqt bilan ishlash: muddatni o‘qish va ko‘rsatish (standart: Toshkent vaqti)
const TZ = () => process.env.TZ_NAME || 'Asia/Tashkent';

function localParts(ts) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ(),
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ts));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  return {
    year: g('year'),
    month: g('month'),
    day: g('day'),
    hour: g('hour'),
    minute: g('minute'),
    second: g('second'),
  };
}

// Mahalliy sana/vaqtni (TZ bo‘yicha) UTC timestamp ga o‘girish
function localToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = localParts(guess);
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - guess;
  return guess - offset;
}

const validDate = (y, mo, d) => {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

const UNITS = {
  daqiqa: 60e3,
  min: 60e3,
  minut: 60e3,
  soat: 36e5,
  hour: 36e5,
  h: 36e5,
  kun: 864e5,
  day: 864e5,
  d: 864e5,
  hafta: 7 * 864e5,
};

// Qabul qilinadigan formatlar:
//   25.12.2026 18:00 · 25.12 18:00 · 25.12.2026 (kun oxiri 23:59) · 18:00 (bugun/ertaga)
//   3 kun · 12 soat · 30 daqiqa · 1 hafta
// Noto‘g‘ri bo‘lsa null qaytaradi
export function parseDeadline(text, now = Date.now()) {
  const t = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

  let m = t.match(/^(\d+) ?([a-z‘’']+)$/);
  if (m) {
    const unit = UNITS[m[2].replace(/[‘’']/g, '')];
    const n = Number(m[1]);
    return unit && n > 0 ? now + n * unit : null;
  }

  m = t.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?(?:[ ,]+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const cur = localParts(now);
    let y = m[3] ? Number(m[3]) : cur.year;
    if (y < 100) y += 2000;
    const mo = Number(m[2]);
    const d = Number(m[1]);
    const h = m[4] ? Number(m[4]) : 23;
    const mi = m[5] ? Number(m[5]) : 59;
    if (!validDate(y, mo, d) || h > 23 || mi > 59) return null;
    let ts = localToUtc(y, mo, d, h, mi);
    if (!m[3] && ts <= now && validDate(y + 1, mo, d)) ts = localToUtc(y + 1, mo, d, h, mi);
    return ts;
  }

  m = t.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    const cur = localParts(now);
    let ts = localToUtc(cur.year, cur.month, cur.day, h, mi);
    if (ts <= now) ts += 864e5;
    return ts;
  }
  return null;
}

// 25.12.2026 18:00
export function fmtDate(ts) {
  const p = localParts(ts);
  const z = (n) => String(n).padStart(2, '0');
  return `${z(p.day)}.${z(p.month)}.${p.year} ${z(p.hour)}:${z(p.minute)}`;
}

// 2 kun 3 soat · 3 soat 15 daqiqa · 15 daqiqa
export function fmtLeft(ms) {
  if (ms <= 0) return '0 daqiqa';
  const d = Math.floor(ms / 864e5);
  const h = Math.floor((ms % 864e5) / 36e5);
  const mi = Math.floor((ms % 36e5) / 60e3);
  const parts = [];
  if (d) parts.push(`${d} kun`);
  if (h) parts.push(`${h} soat`);
  if (mi && !d) parts.push(`${mi} daqiqa`);
  return parts.slice(0, 2).join(' ') || '1 daqiqadan kam';
}

export const timeNow = () => fmtDate(Date.now());
