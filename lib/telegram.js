import { cfg } from './config.js';

// Telegram Bot API ga oddiy so‘rov (hech qanday kutubxonasiz)
export async function tg(method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${cfg().token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`${method}: ${data.description}`);
    err.code = data.error_code;
    throw err;
  }
  return data.result;
}
