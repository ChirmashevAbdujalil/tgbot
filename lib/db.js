import { Redis } from '@upstash/redis';
import { createClient } from 'redis';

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

// Oddiy (TCP) Redis manzili: Redis Cloud ("Redis — Official Redis for Vercel") va boshqalar
export function redisTcpUrl(env = process.env) {
  const k = Object.keys(env).find(
    (k) => (k.endsWith('REDIS_URL') || k.endsWith('KV_URL')) && /^rediss?:\/\//.test(env[k] || ''),
  );
  return k ? env[k] : null;
}

// node-redis mijozini Upstash bilan bir xil interfeysga keltiramiz (qiymatlar JSON ko‘rinishida saqlanadi)
function tcpStore(url) {
  const client = createClient({ url, socket: { connectTimeout: 5000 } });
  client.on('error', (e) => console.error('[redis]', e.message));
  let ready;
  const c = async () => {
    if (!ready) ready = client.connect().catch((e) => ((ready = null), Promise.reject(e)));
    await ready;
    return client;
  };
  const enc = (v) => JSON.stringify(v);
  const dec = (v) => {
    if (v === null || v === undefined) return null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  return {
    get: async (k) => dec(await (await c()).get(k)),
    async set(k, v, opts = {}) {
      const o = {};
      if (opts.ex) o.EX = opts.ex;
      if (opts.nx) o.NX = true;
      return (await c()).set(k, enc(v), o);
    },
    getdel: async (k) => dec(await (await c()).getDel(k)),
    del: async (k) => (await c()).del(k),
    incr: async (k) => (await c()).incr(k),
    hget: async (k, f) => dec(await (await c()).hGet(k, String(f))),
    async hgetall(k) {
      const h = await (await c()).hGetAll(k);
      if (!h || !Object.keys(h).length) return null;
      return Object.fromEntries(Object.entries(h).map(([f, v]) => [f, dec(v)]));
    },
    hsetnx: async (k, f, v) => ((await (await c()).hSetNX(k, String(f), enc(v))) ? 1 : 0),
    hset: async (k, obj) => (await c()).hSet(k, Object.fromEntries(Object.entries(obj).map(([f, v]) => [f, enc(v)]))),
    hincrby: async (k, f, n) => (await c()).hIncrBy(k, String(f), n),
    hdel: async (k, f) => (await c()).hDel(k, String(f)),
    lpush: async (k, ...vals) => (await c()).lPush(k, vals.map(enc)),
    lrange: async (k, a, b) => (await (await c()).lRange(k, a, b)).map(dec),
  };
}

function createDb() {
  const conf = redisConfig();
  if (conf) return new Redis(conf);
  const tcp = redisTcpUrl();
  if (tcp) return tcpStore(tcp);

  if (process.env.VERCEL) {
    throw new Error(
      'Redis sozlanmagan! Vercel loyihasiga Upstash Redis ulang ' +
        '(KV_REST_API_URL/KV_REST_API_TOKEN, UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN yoki REDIS_URL).',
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
    async hset(k, obj) {
      const h = hash(k);
      for (const [f, v] of Object.entries(obj)) h[f] = clone(v);
      return Object.keys(obj).length;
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

export const hasRedis = () => Boolean(redisConfig() || redisTcpUrl());
