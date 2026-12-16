import { Redis } from '@upstash/redis';

// Vercel serverless funksiyalari xotirani saqlamaydi, shuning uchun ma’lumotlar
// Upstash Redis da saqlanadi (Vercel Marketplace → Upstash for Redis, bepul tarif yetarli).
// Lokal sinov uchun Redis sozlanmagan bo‘lsa — vaqtinchalik xotira ishlatiladi.

// Upstash ulanish ma’lumotlarini topish. Vercel integratsiyasi turli nomlar bilan qo‘shishi mumkin:
// KV_REST_API_URL/TOKEN, UPSTASH_REDIS_REST_URL/TOKEN (prefiks bilan ham) yoki faqat REDIS_URL.
export function redisConfig(env = process.env) {
  const keys = Object.keys(env).filter((k) => env[k]);
  const pairs = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ];
  for (const [u, t] of pairs) {
    for (const k of keys.filter((k) => k.endsWith(u))) {
      const token = env[k.slice(0, -u.length) + t];
      if (token) return { url: env[k], token };
    }
  }
  // rediss://default:TOKEN@xxx.upstash.io:6379 → REST: https://xxx.upstash.io + TOKEN
  for (const k of keys.filter((k) => k.endsWith('REDIS_URL') || k.endsWith('KV_URL'))) {
    try {
      const u = new URL(env[k]);
      if (u.hostname.endsWith('.upstash.io') && u.password) {
        return { url: `https://${u.hostname}`, token: decodeURIComponent(u.password) };
      }
    } catch {}
  }
  return null;
}

function createDb() {
  const conf = redisConfig();
  if (conf) return new Redis(conf);

  if (process.env.VERCEL) {
    throw new Error(
      'Redis sozlanmagan! Vercel loyihasiga Upstash Redis ulang ' +
        '(KV_REST_API_URL/KV_REST_API_TOKEN, UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN yoki REDIS_URL).'
    );
  }
  console.warn('[db] Redis sozlanmagan — vaqtinchalik xotira ishlatilmoqda (faqat lokal sinov uchun).');
  return memoryStore();
}

export function memoryStore() {
  const kv = new Map();
  const exp = new Map();
  const alive = (k) => {
    const t = exp.get(k);
    if (t && t < Date.now()) {
      kv.delete(k);
      exp.delete(k);
    }
    return kv.has(k);
  };
  const clone = (v) => (v === undefined ? null : structuredClone(v));
  const hash = (k) => {
    if (!alive(k)) kv.set(k, {});
    return kv.get(k);
  };
  const get = async (k) => (alive(k) ? clone(kv.get(k)) : null);
  const del = async (k) => {
    exp.delete(k);
    return kv.delete(k) ? 1 : 0;
  };
  return {
    get,
    del,
    async set(k, v, opts = {}) {
      if (opts.nx && alive(k)) return null;
      kv.set(k, clone(v));
      if (opts.ex) exp.set(k, Date.now() + opts.ex * 1000);
      else exp.delete(k);
      return 'OK';
    },
    async getdel(k) {
      const v = await get(k);
      await del(k);
      return v;
    },
    async incr(k) {
      const n = Number(alive(k) ? kv.get(k) : 0) + 1;
      kv.set(k, n);
      return n;
    },
    async hget(k, f) {
      return alive(k) ? clone(kv.get(k)[f]) : null;
    },
    async hgetall(k) {
      return alive(k) && Object.keys(kv.get(k)).length ? clone(kv.get(k)) : null;
    },
    async hdel(k, f) {
      if (!alive(k) || !(f in kv.get(k))) return 0;
      delete kv.get(k)[f];
      return 1;
    },
    async hsetnx(k, f, v) {
      const h = hash(k);
      if (f in h) return 0;
      h[f] = v;
      return 1;
    },
    async hincrby(k, f, n) {
      const h = hash(k);
      h[f] = Number(h[f] || 0) + n;
      return h[f];
    },
    async lpush(k, ...vals) {
      if (!alive(k)) kv.set(k, []);
      const l = kv.get(k);
      l.unshift(...vals.reverse());
      return l.length;
    },
    async lrange(k, start, stop) {
      const l = alive(k) ? kv.get(k) : [];
      return clone(l.slice(start, stop === -1 ? undefined : stop + 1));
    },
  };
}

let instance;
export function db() {
  if (!instance) instance = createDb();
  return instance;
}

export const hasRedis = () => Boolean(redisConfig());
