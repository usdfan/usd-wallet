// Shared wire format. The payload is signed as transmitted, never re-serialized.
export const VERSION = '1.4.0';
export const MODULE_PATH = '/module/pc/gadget/usdfan-enhance/';
export const MAX_BODY = 65536;
const encoder = new TextEncoder();
export const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export function unhex(value) {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(value)) throw new Error('invalid_secret');
  return Uint8Array.from(value.match(/../g), v => Number.parseInt(v, 16));
}
export function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
export const nonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export async function hmac(secret, value) {
  if (!/^[a-f0-9]{64}$/.test(secret || '')) throw new Error('invalid_bridge_secret');
  const key = await crypto.subtle.importKey('raw', unhex(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}
function material(scope, e) {
  return ['usdfan-tg-v1', scope, e.action, e.timestamp, e.nonce, e.payload].join('\n');
}
export async function sign(secret, scope, action, payload, options = {}) {
  const e = { v: 1, action, timestamp: Math.floor((options.now ?? Date.now()) / 1000), nonce: options.nonce || nonce(), payload: JSON.stringify(payload) };
  e.signature = await hmac(secret, material(scope, e));
  return e;
}
export async function verify(secret, scope, e, options = {}) {
  if (!e || e.v !== 1 || !/^[a-z_]{1,40}$/.test(e.action || '') || !Number.isSafeInteger(e.timestamp)
      || !/^[a-f0-9]{32}$/.test(e.nonce || '') || typeof e.payload !== 'string' || encoder.encode(e.payload).length > MAX_BODY
      || Math.abs(Math.floor((options.now ?? Date.now()) / 1000) - e.timestamp) > 300
      || (options.action && e.action !== options.action) || (options.nonce && e.nonce !== options.nonce)
      || !equal(await hmac(secret, material(scope, e)), e.signature)) throw new Error('invalid_signature');
  return JSON.parse(e.payload);
}
export async function seal(secret, value) {
  const key = await crypto.subtle.importKey('raw', unhex(secret), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode('usdfan-tg-config-v1') }, key, encoder.encode(JSON.stringify(value)));
  return { iv: hex(iv), ciphertext: hex(new Uint8Array(bytes)) };
}
export async function open(secret, value) {
  const key = await crypto.subtle.importKey('raw', unhex(secret), 'AES-GCM', false, ['decrypt']);
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(value.iv), additionalData: encoder.encode('usdfan-tg-config-v1') }, key, unhex(value.ciphertext));
  return JSON.parse(new TextDecoder().decode(bytes));
}
export function httpsOrigin(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search || u.pathname !== '/' || u.port) throw new Error('invalid_origin');
  if (!/^[a-z0-9.-]+$/.test(u.hostname) || !u.hostname.includes('.') || /^[0-9.]+$/.test(u.hostname) || u.hostname.endsWith('.local')) throw new Error('invalid_origin');
  return u.origin;
}
export function tgId(value, signed = false) {
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof s !== 'string' || !(signed ? /^-[1-9][0-9]{0,15}$/ : /^[1-9][0-9]{0,15}$/).test(s)
      || !Number.isSafeInteger(Number(s))) throw new Error('invalid_telegram_id');
  return s;
}
export async function readJson(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY) throw new Error('request_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('missing_body');
  let size = 0;
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { await reader.cancel(); throw new Error('request_too_large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
export const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
