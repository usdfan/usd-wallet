import { json, VERSION } from './protocol.mjs';
import { miniAppAsset } from './miniapp.mjs';
export { TelegramGate } from './gate.mjs';

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') return json({ service: 'usdfan-telegram', version: VERSION });
    if (request.method === 'GET') { const asset = miniAppAsset(path); if (asset) return asset; }
    if (!['/control', '/telegram/webhook', '/join/check'].includes(path)) return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    try {
      // A single stable object for this deployment, not one object per applicant.
      const id = env.TELEGRAM_GATE.idFromName('usdfan-telegram-v1');
      return await env.TELEGRAM_GATE.get(id).fetch(request);
    } catch {
      // Never expose upstream exceptions: Telegram URLs contain the bot token.
      return json({ error: 'service_unavailable' }, 503);
    }
  },
};
