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
    err.retryAfter = data.parameters?.retry_after;
    throw err;
  }
  return data.result;
}

// Fayl yuborish (sendDocument): multipart/form-data
export async function tgUpload(method, params, field, filename, content, type = 'text/csv') {
  const fd = new FormData();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  fd.append(field, new Blob([content], { type }), filename);
  const res = await fetch(`https://api.telegram.org/bot${cfg().token}/${method}`, { method: 'POST', body: fd });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`${method}: ${data.description}`);
    err.code = data.error_code;
    throw err;
  }
  return data.result;
}
