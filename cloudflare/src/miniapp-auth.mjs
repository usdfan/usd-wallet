import { equal, hex, tgId } from './protocol.mjs';

const encoder = new TextEncoder();
async function mac(key, value) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(value)));
}

// This is Telegram Mini App authentication, not the forum bridge or Login Widget protocol.
export async function authenticateMiniApp(raw, token, now = Date.now()) {
  if (typeof raw !== 'string' || encoder.encode(raw).length > 16384 || !raw) throw new Error('invalid_session');
  const params = new URLSearchParams(raw);
  const seen = new Set();
  for (const [key] of params) {
    if (seen.has(key) || !/^[a-z_]+$/.test(key)) throw new Error('invalid_session');
    seen.add(key);
  }
  const hash = params.get('hash');
  if (!/^[a-f0-9]{64}$/.test(hash || '')) throw new Error('invalid_session');
  params.delete('hash');
  params.sort();
  const secret = await mac(encoder.encode('WebAppData'), token);
  const expected = hex(await mac(secret, [...params].map(([key, value]) => key + '=' + value).join('\n')));
  if (!equal(hash, expected)) throw new Error('invalid_session');
  const stamp = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(stamp) || stamp <= 0 || stamp * 1000 > now + 30000 || now - stamp * 1000 > 3600000) throw new Error('session_expired');
  const user = JSON.parse(params.get('user') || 'null');
  const chat = JSON.parse(params.get('chat') || 'null');
  const query = params.get('chat_join_request_query_id');
  if (user?.is_bot || !validQuery(query)) throw new Error('invalid_session');
  return { user_id: tgId(user?.id), chat_id: tgId(chat?.id, true), query_id: query };
}

export const validQuery = value => typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value);
export function displayUsername(user) {
  const name = String(user?.username || [user?.first_name, user?.last_name].filter(Boolean).join(' ') || '新用户')
    .normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  return Array.from(name || '新用户').slice(0, 128).join('');
}
export function welcomeText(template, event) {
  const text = template.replace(/\{(username|userid)\}/g, (_, key) => key === 'username' ? event.display_name || '新用户' : event.user_id);
  return Array.from(text).slice(0, 4096).join('');
}
