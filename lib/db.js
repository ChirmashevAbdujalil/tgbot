import { Redis } from '@upstash/redis';

// Vercel serverless funksiyalari xotirani saqlamaydi, shuning uchun ma’lumotlar
// Upstash Redis da saqlanadi (Vercel Marketplace → Upstash for Redis, bepul tarif yetarli).
// Lokal sinov uchun Redis sozlanmagan bo‘lsa — vaqtinchalik xotira ishlatiladi.

function createDb() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) return new Redis({ url, token });

  if (process.env.VERCEL) {
    throw new Error(
      'Redis sozlanmagan! Vercel loyihasiga Upstash Redis ulang ' +
        '(KV_REST_API_URL/KV_REST_API_TOKEN yoki UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN).'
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

export const hasRedis = () =>
  Boolean(
    (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) &&
      (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)
  );
