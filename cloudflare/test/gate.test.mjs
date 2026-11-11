import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { Script } from 'node:vm';
import { TelegramGate } from '../src/gate.mjs';
import worker from '../src/index.mjs';
import { sign, verify, seal, open } from '../src/protocol.mjs';
import { authenticateMiniApp, displayUsername, welcomeText } from '../src/miniapp-auth.mjs';
import { MINIAPP_JS } from '../src/miniapp.mjs';
const test = globalThis.__usdfanRegisterTest || nodeTest;

const SECRET = 'ab'.repeat(32);
const KEY = 'cd'.repeat(32);
const TOKEN = '42:NEVER_LOG_THIS_TOKEN';

// Actual SQLite executes production queries. Only Cloudflare's storage/Alarm host API is adapted.
function storageContext(backing = { db: new DatabaseSync(':memory:'), kv: new Map(), alarm: null }) {
  const storage = {
    sql: { exec(sql, ...params) {
      if (sql.includes(';')) { backing.db.exec(sql); return []; }
      const stmt = backing.db.prepare(sql);
      if (stmt.columns().length) return stmt.all(...params);
      stmt.run(...params); return [];
    } },
    async get(key) { return structuredClone(backing.kv.get(key)); },
    async put(key, value) { backing.kv.set(key, structuredClone(value)); },
    async delete(key) { backing.kv.delete(key); },
    async getAlarm() { return backing.alarm; },
    async setAlarm(at) { backing.alarm = Number(at); },
    async deleteAlarm() { backing.alarm = null; },
    async transaction(fn) {
      const saved = { kv: structuredClone(backing.kv), alarm: backing.alarm };
      backing.db.exec('BEGIN IMMEDIATE');
      try { const value = await fn(storage); backing.db.exec('COMMIT'); return value; }
      catch (error) { backing.db.exec('ROLLBACK'); backing.kv = saved.kv; backing.alarm = saved.alarm; throw error; }
    },
  };
  return { storage, blockConcurrencyWhile: fn => fn(), backing };
}

async function setup(options = {}) {
  const ctx = storageContext();
  let clock = 1700000000000;
  const fixture = {
    source: { forum_origin: 'https://forum.example', worker_url: 'https://gate.example', mode: options.mode || 'auto', group: '@test_group', instruction: '请先到论坛绑定 Telegram', bind_url: 'https://forum.example', join_flow: options.flow || 'legacy', welcome_template: options.welcome || '', bot_token: TOKEN, bot_username: 'usdfan_bot', generation:1, source_revision: '1'.repeat(64) },
    eligibility: new Map([['1', true], ['2', false], ['3', true]]), reasons: new Map(),
    members: new Map(), telegramCalls: [], forumCalls: [], webhook: '', forumDown: false, rateLimit: false,
    ambiguous: false, requestClosed: false, rights: true, supportsQueries: true, guard: true,
    advance(ms) { clock += ms; },
    setClock(ms) { clock = ms; },
    now() { return clock; },
    ctx,
  };
  const env = { BRIDGE_SECRET: SECRET, CONFIG_ENCRYPTION_KEY: KEY, FORUM_ORIGIN: 'https://forum.example', __now: () => clock,
    __fetch: async (url, options) => {
      if (url.startsWith('https://forum.example/')) {
        if (fixture.forumDown) throw new Error('private internal failure: ' + TOKEN);
        const action = url.split('/').at(-1);
        const envelope = JSON.parse(JSON.parse(options.body).envelope);
        const payload = await verify(SECRET, 'forum', envelope, { now: clock, action });
        fixture.forumCalls.push({ action, payload });
        let data;
        if (action === 'telegram_runtime_config') data = fixture.source;
        else {
          if (fixture.onEligibility) await fixture.onEligibility();
          data = { mode: fixture.source.mode, source_revision: fixture.source.source_revision, items: payload.telegram_ids.map(id => ({ telegram_id: id, eligible: fixture.eligibility.get(id) === true, reason: fixture.reasons.get(id) || (fixture.eligibility.get(id) ? 'bound' : 'unbound') })) };
        }
        const reply = await sign(SECRET, 'forum_response', action, { ok: true, data }, { now: clock, nonce: envelope.nonce });
        return Response.json({ code: fixture.businessFailure ? 0 : 1, data: { reply } });
      }
      assert.ok(url.startsWith('https://api.telegram.org/bot' + TOKEN + '/'));
      const method = url.split('/').at(-1);
      const payload = JSON.parse(options.body);
      fixture.telegramCalls.push({ method, payload });
      if (method === 'sendMessage' && fixture.messageDown) throw new Error('temporary private-message failure');
      if (method === 'sendMessage' && fixture.onMessage) await fixture.onMessage();
      let result = true;
      if (method === 'getMe') result = { id: 42, username: 'usdfan_bot', can_join_groups: true, supports_join_request_queries: fixture.supportsQueries };
      if (method === 'getChat') result = { id: -100123, type: 'supergroup', title: '测试群', username: 'test_group', guard_bot: fixture.guard ? { id: 42 } : undefined, join_by_request: true, join_to_send_messages: true };
      if (method === 'getChatMember') result = payload.user_id === '42' ? { status: 'administrator', can_invite_users: fixture.rights } : { status: fixture.members.get(String(payload.user_id)) || 'left' };
      if (method === 'getWebhookInfo') result = { url: fixture.webhook, pending_update_count: 0 };
      if (method === 'setWebhook') fixture.webhook = payload.url;
      if (method === 'deleteWebhook') fixture.webhook = '';
      if (method === 'sendChatJoinRequestWebApp' && fixture.appDeliveryDown) throw new Error('temporary app delivery failure');
      if (method === 'answerChatJoinRequestQuery') {
        if (fixture.queryExpired && payload.result !== 'queue') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: QUERY_ID_INVALID' }, { status: 400 });
        if (payload.result === 'approve') {
          const event = Array.from(fixture.ctx.backing.db.prepare('SELECT * FROM events WHERE query_id=?').all(payload.chat_join_request_query_id))[0];
          fixture.members.set(event.user_id, 'member');
          if (fixture.ambiguous) { fixture.ambiguous = false; throw new Error('uncertain query approval'); }
        }
      }
      if (method === 'sendMessage' && String(payload.chat_id).startsWith('-')) {
        if (fixture.welcomeRateLimit) { fixture.welcomeRateLimit = false; return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 }); }
        result = { message_id: 500 + fixture.telegramCalls.length };
        if (fixture.welcomeAmbiguous) throw new Error('uncertain welcome delivery');
      }
      if (method === 'deleteMessage' && fixture.deleteDown) throw new Error('temporary deletion failure');
      if (method === 'deleteMessage' && fixture.alreadyDeleted) return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to delete not found' }, { status: 400 });
      if (method === 'approveChatJoinRequest' || method === 'declineChatJoinRequest') {
        if (fixture.rateLimit) { fixture.rateLimit = false; return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 }); }
        if (fixture.requestClosed) return Response.json({ ok: false, error_code: 400, description: 'Bad Request: HIDE_REQUESTER_MISSING' }, { status: 400 });
        if (method === 'approveChatJoinRequest') fixture.members.set(String(payload.user_id), 'member');
        if (fixture.ambiguous) { fixture.ambiguous = false; throw new Error('timeout at https://api.telegram.org/bot' + TOKEN); }
      }
      return Response.json({ ok: true, result });
    },
  };
  fixture.env = env;
  fixture.gate = new TelegramGate(ctx, env);
  await fixture.gate.ready;
  fixture.control = async (action, payload = {}, envelope) => {
    const e = envelope || await sign(SECRET, 'cloud', action, payload, { now: clock });
    const res = await fixture.gate.fetch(new Request('https://gate.example/control', { method: 'POST', body: JSON.stringify(e) }));
    const body = await res.json();
    const reply = body.reply ? await verify(SECRET, 'cloud_response', body.reply, { now: clock, action, nonce: e.nonce }) : body;
    return { status: res.status, reply };
  };
  fixture.join = async (id = '1', updateId = 100, date = Math.floor(clock / 1000), extra = {}) => {
    const req = new Request('https://gate.example/telegram/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': fixture.gate.config.webhook_secret }, body: JSON.stringify({ update_id: updateId, chat_join_request: { ...extra, chat: { id: -100123 }, from: { id: Number(id), ...extra.from }, date, user_chat_id: Number(id) + 1000 } }) });
    return fixture.gate.fetch(req);
  };
  fixture.guardJoin = (id = '1', updateId = 100) => fixture.join(id, updateId, Math.floor(clock / 1000), { query_id: 'query-' + updateId, from: { username: 'CompleteUserName', first_name: 'First', last_name: 'Last' } });
  fixture.initData = (id = '1', updateId = 100, fields = {}) => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(clock / 1000)), user: JSON.stringify({ id: Number(id) }), chat: JSON.stringify({ id: -100123, type: 'supergroup' }), chat_join_request_query_id: 'query-' + updateId, ...fields });
    params.sort();
    const key = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    const hash = createHmac('sha256', key).update([...params].map(([key, value]) => key + '=' + value).join('\n')).digest('hex');
    params.set('hash', hash); return params.toString();
  };
  fixture.check = async (id = '1', updateId = 100, raw, origin = 'https://gate.example') => {
    const r = await fixture.gate.fetch(new Request('https://gate.example/join/check', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ init_data: raw || fixture.initData(id, updateId) }) }));
    return { status: r.status, body: await r.json() };
  };
  fixture.wake = async () => { ctx.backing.alarm = null; await fixture.gate.alarm(); };
  fixture.operations = method => fixture.telegramCalls.filter(c => c.method === method);
  const synced = await fixture.control('sync');
  assert.equal(synced.reply.ok, true, JSON.stringify(synced.reply));
  fixture.telegramCalls.length = 0; fixture.forumCalls.length = 0;
  return fixture;
}

test('signatures bind direction, action, nonce, payload and freshness; encryption authenticates ciphertext', async () => {
  const e = await sign(SECRET, 'forum', 'telegram_eligibility', { telegram_ids: ['123'] }, { now: 1700000000000, nonce: 'cd'.repeat(16) });
  assert.equal(e.signature, 'c5d46848a97cf3e6ef8056cac856038375f7af4aac847eba401f31089771f69c');
  assert.deepEqual(await verify(SECRET, 'forum', e, { now: 1700000000000 }), { telegram_ids: ['123'] });
  for (const scope of ['cloud', 'forum_response']) await assert.rejects(verify(SECRET, scope, e, { now: 1700000000000 }));
  await assert.rejects(verify(SECRET, 'forum', e, { now: 1700000301000 }));
  await assert.rejects(verify(SECRET, 'forum', { ...e, payload: '{}' }, { now: 1700000000000 }));
  const encrypted = await seal(KEY, { bot_token: TOKEN });
  assert.ok(!JSON.stringify(encrypted).includes(TOKEN));
  assert.deepEqual(await open(KEY, encrypted), { bot_token: TOKEN });
  await assert.rejects(open('ef'.repeat(32), encrypted));
});

test('production transport preserves the runtime receiver for forum and Telegram requests', async () => {
  const f = await setup({ mode: 'off' });
  const originalFetch = globalThis.fetch;
  try {
    // Workers' native fetch rejects an unrelated receiver; injected arrow mocks do not.
    globalThis.fetch = function (...args) {
      assert.equal(this, globalThis, 'native fetch must retain its global receiver');
      assert.equal(args[1].redirect, 'manual', 'Workers supports manual redirects, not error');
      return f.env.__fetch(...args);
    };
    const { __fetch, ...productionEnv } = f.env;
    f.gate = new TelegramGate(f.ctx, productionEnv);
    await f.gate.ready;
    const result = await f.control('sync');
    assert.equal(result.reply.ok, true, JSON.stringify(result.reply));
    assert.equal(f.forumCalls[0].action, 'telegram_runtime_config');
    assert.equal(f.operations('getMe').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('webhook accepts durably before forum access; one batch looks up up to twenty applicants', async () => {
  const f = await setup();
  assert.equal(f.ctx.backing.alarm, null);
  assert.equal((await f.join('1', 100)).status, 200);
  assert.equal((await f.join('2', 101)).status, 200);
  assert.equal(f.forumCalls.length, 0);
  assert.ok(f.ctx.backing.alarm != null);
  await f.wake();
  assert.equal(f.forumCalls.length, 1);
  assert.deepEqual(f.forumCalls[0].payload.telegram_ids, ['1', '2']);
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(f.gate.getEvent('42:101').status, 'declined');
  assert.equal(f.operations('sendMessage').length, 1);
  assert.equal(f.ctx.backing.alarm, null);
  assert.equal(f.operations('getUpdates').length, 0);
});

test('duplicate deliveries and duplicate alarms never repeat a completed approval', async () => {
  const f = await setup();
  await f.join(); await f.join();
  await f.wake(); await f.wake(); await f.join();
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.equal(f.gate.history({}).items.length, 1);
  assert.equal(f.ctx.backing.alarm, null);
});

test('forum outage preserves the application, then rechecks binding after recovery', async () => {
  const f = await setup(); f.forumDown = true;
  assert.equal((await f.join()).status, 200);
  await f.wake();
  const event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'retry'); assert.equal(event.reason, 'forum_unavailable');
  assert.equal(f.operations('approveChatJoinRequest').length, 0); assert.equal(f.operations('declineChatJoinRequest').length, 0);
  f.forumDown = false; f.eligibility.set('1', false); f.setClock(event.next_at + 1);
  await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'declined');
});

test('HTTP 200 with a failed LightSNS business envelope is never a denial decision', async () => {
  const f = await setup(); f.businessFailure = true;
  await f.join(); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'retry');
  assert.equal(f.operations('declineChatJoinRequest').length, 0);
});

test('forum redirects remain unresolved without forwarding signed requests or denying applicants', async () => {
  const f = await setup();
  const calls = [];
  f.gate.net = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://untrusted.example/' } });
  };
  await f.join(); await f.wake();
  assert.deepEqual(calls, ['https://forum.example/module/pc/gadget/usdfan-enhance/telegram_eligibility']);
  assert.equal(f.gate.getEvent('42:100').status, 'retry');
  assert.equal(f.operations('approveChatJoinRequest').length, 0);
  assert.equal(f.operations('declineChatJoinRequest').length, 0);
});

test('restart recovers uncertain results and verifies actual membership before any repeat operation', async () => {
  const f = await setup(); f.ambiguous = true;
  await f.join(); await f.wake();
  let event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'retry'); assert.equal(event.ambiguous, 1);
  const restarted = storageContext(f.ctx.backing);
  f.gate = new TelegramGate(restarted, f.env); await f.gate.ready;
  f.setClock(event.next_at + 1); await f.wake();
  event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'closed'); assert.equal(event.reason, 'membership_confirmed');
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.ok(!JSON.stringify(await f.gate.status()).includes(TOKEN));
  assert.ok(!JSON.stringify(f.gate.history({})).includes(TOKEN));
});

test('rate limits use Telegram retry_after and expired retries are silently dismissed', async () => {
  const f = await setup(); f.rateLimit = true;
  await f.join(); await f.wake();
  let event = f.gate.getEvent('42:100');
  assert.ok(event.next_at - f.now() >= 60000);
  f.setClock(event.deadline_at + 1); await f.wake();
  event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'dismissed'); assert.equal(f.ctx.backing.alarm, null);
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  assert.deepEqual(f.gate.history({}).items, []);
  assert.deepEqual((await f.gate.status()).counts, {});
});

test('new applications supersede older retries; old and trial applications are never swept into auto mode', async () => {
  const f = await setup({ mode: 'observe' });
  await f.join(); await f.wake(); assert.equal(f.gate.getEvent('42:100').status, 'observed');
  f.advance(2000); f.source.mode = 'auto'; f.source.source_revision = '2'.repeat(64); await f.control('sync');
  await f.join('1', 101, Math.floor(f.now() / 1000) - 1); assert.equal(f.gate.getEvent('42:101').status, 'manual');
  await f.join('1', 102); await f.join('1', 103);
  assert.equal(f.gate.getEvent('42:102').status, 'superseded');
  await f.wake();
  assert.equal(f.gate.getEvent('42:103').status, 'approved'); assert.equal(f.operations('approveChatJoinRequest').length, 1);
});

test('configuration changes during eligibility lookup stop stale decisions', async () => {
  const f = await setup(); await f.join();
  f.source.mode = 'off'; f.source.source_revision = '3'.repeat(64);
  await f.wake();
  assert.equal(f.gate.config.mode, 'off'); assert.equal(f.gate.getEvent('42:100').status, 'manual');
  assert.equal(f.operations('approveChatJoinRequest').length, 0);
});

test('forged callbacks and replayed controls are rejected; secrets are encrypted at rest and absent from status', async () => {
  const f = await setup();
  const forged = new Request('https://gate.example/telegram/webhook', { method: 'POST', body: '{}' });
  assert.equal((await f.gate.fetch(forged)).status, 403);
  const envelope = await sign(SECRET, 'cloud', 'status', {}, { now: f.now() });
  assert.equal((await f.control('status', {}, envelope)).reply.ok, true);
  assert.equal((await f.control('status', {}, envelope)).reply.error, 'replayed_request');
  assert.ok(!JSON.stringify([...f.ctx.backing.kv]).includes(TOKEN));
  assert.ok(!JSON.stringify((await f.control('status')).reply).includes(TOKEN));
});

test('foreign webhooks are never overwritten or removed', async () => {
  const f = await setup(); f.webhook = 'https://other.example/secret-path';
  assert.equal((await f.control('webhook_register')).reply.error, 'foreign_webhook');
  assert.equal((await f.control('webhook_remove')).reply.error, 'foreign_webhook');
  assert.equal(f.operations('setWebhook').length, 0); assert.equal(f.operations('deleteWebhook').length, 0);
  assert.ok(!JSON.stringify((await f.control('webhook_status')).reply).includes('secret-path'));
});

test('events and their alarms commit together; storage failure does not acknowledge a new application', async () => {
  const f = await setup(); const original = f.ctx.storage.setAlarm;
  f.ctx.storage.setAlarm = async () => { throw new Error('storage quota'); };
  assert.equal((await f.join()).status, 503);
  assert.equal(f.gate.getEvent('42:100'), undefined);
  f.ctx.storage.setAlarm = original;
  assert.equal((await f.join()).status, 200); assert.ok(f.ctx.backing.alarm != null);
});

test('Bot permission loss pauses processing, and no requests are made when idle', async () => {
  const f = await setup(); await f.join();
  const request = new Request('https://gate.example/telegram/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': f.gate.config.webhook_secret }, body: JSON.stringify({ update_id: 200, my_chat_member: { chat: { id: -100123 }, new_chat_member: { user: { id: 42 }, status: 'member' } } }) });
  assert.equal((await f.gate.fetch(request)).status, 200);
  const before = f.telegramCalls.length + f.forumCalls.length;
  await f.wake(); await f.gate.status();
  assert.equal(f.gate.config.mode, 'off'); assert.equal(f.ctx.backing.alarm, null);
  assert.equal(f.telegramCalls.length + f.forumCalls.length, before);
});

test('cleanup retains unresolved records, while public Worker routes never disclose configuration', async () => {
  const f = await setup(); await f.join('1', 100); await f.wake(); await f.join('2', 101, Math.floor(f.now() / 1000) - 5);
  f.advance(31 * 86400000); await f.gate.cleanup();
  assert.equal(f.gate.getEvent('42:100'), undefined); assert.equal(f.gate.getEvent('42:101').status, 'manual');
  const health = await worker.fetch(new Request('https://gate.example/health'), {});
  assert.equal(health.status, 200); assert.ok(!(await health.text()).includes(TOKEN));
  assert.equal((await worker.fetch(new Request('https://gate.example/control'), {})).status, 405);
});

test('an older signed configuration cannot roll back a newer configuration generation', async () => {
  const f = await setup();
  f.source.generation = 3; f.source.source_revision = '3'.repeat(64);
  assert.equal((await f.control('sync')).reply.ok, true);
  f.source.generation = 2; f.source.source_revision = '2'.repeat(64);
  assert.equal((await f.control('sync')).reply.error, 'stale_configuration');
  assert.equal(f.gate.config.generation, 3);
});

test('manual replay cannot execute a request superseded by a newer application', async () => {
  const f = await setup();
  await f.join('1', 100, Math.floor(f.now() / 1000) - 1);
  assert.equal(f.gate.getEvent('42:100').status, 'manual');
  await f.join('1', 101); await f.wake();
  assert.equal((await f.control('retry', { event_key: '42:100' })).reply.error, 'event_superseded');
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
});

test('invalid control signatures receive no authenticated response or side effects', async () => {
  const f = await setup();
  const e = await sign(SECRET, 'cloud', 'pause', {}, { now: f.now() }); e.signature = '00'.repeat(32);
  const res = await f.gate.fetch(new Request('https://gate.example/control', { method: 'POST', body: JSON.stringify(e) }));
  assert.equal(res.status, 401); assert.equal((await res.json()).reply, undefined);
  assert.equal(f.gate.config.mode, 'auto');
});

test('unavailable bound accounts are declined without incorrectly asking them to bind again', async () => {
  const f = await setup(); f.eligibility.set('1', false); f.reasons.set('1', 'account_unavailable');
  await f.join(); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'declined');
  assert.equal(f.operations('sendMessage').length, 0);
});

test('failed private guidance cannot prevent rejection of an unbound applicant', async () => {
  const f = await setup(); f.messageDown = true;
  await f.join('2'); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'declined');
  assert.equal(f.operations('sendMessage').length, 1);
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  assert.equal(f.ctx.backing.alarm, null);
});

test('slow Telegram calls cannot apply an old eligibility snapshot after the user has bound', async () => {
  const f = await setup();
  f.onMessage = async () => { f.advance(31000); f.eligibility.set('2', true); };
  await f.join('2'); await f.wake();
  const event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'retry'); assert.equal(event.reason, 'eligibility_expired');
  assert.equal(f.operations('declineChatJoinRequest').length, 0);
  f.setClock(event.next_at + 1); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(f.operations('sendMessage').length, 1);
});

test('Mini App identity uses Telegram HMAC, rejects tampering, duplicate fields and stale sessions', async () => {
  const f = await setup({ flow: 'miniapp' });
  const raw = f.initData('1', 100, { signature: 'signed-field-is-covered-by-hmac' });
  assert.deepEqual(await authenticateMiniApp(raw, TOKEN, f.now()), { user_id: '1', chat_id: '-100123', query_id: 'query-100' });
  await assert.rejects(authenticateMiniApp(raw.replace('query-100', 'query-999'), TOKEN, f.now()));
  await assert.rejects(authenticateMiniApp(raw + '&user=%7B%22id%22%3A2%7D', TOKEN, f.now()));
  await assert.rejects(authenticateMiniApp(raw, TOKEN, f.now() + 3600001));
  await assert.rejects(authenticateMiniApp(f.initData('1', 100, { auth_date: String(f.now() / 1000 + 60) }), TOKEN, f.now()));
});

test('guard query opens the page before forum access and bound users pass without browser cookies', async () => {
  const f = await setup({ flow: 'miniapp', welcome: '欢迎 {username}，你的 ID 是 {userid}' });
  assert.equal((await f.guardJoin()).status, 200);
  assert.equal(f.forumCalls.length, 0);
  assert.equal(f.operations('sendChatJoinRequestWebApp')[0].payload.web_app_url, 'https://gate.example/join');
  const answer = await f.check();
  assert.equal(answer.body.state, 'approved');
  assert.equal(f.operations('answerChatJoinRequestQuery')[0].payload.result, 'approve');
  assert.equal(f.operations('approveChatJoinRequest').length, 0);
  assert.equal(f.operations('sendMessage')[0].payload.text, '欢迎 CompleteUserName，你的 ID 是 1');
  assert.equal(f.operations('sendMessage')[0].payload.parse_mode, undefined);
  const repeated = await f.check();
  assert.equal(repeated.body.state, 'approved');
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 1);
  assert.equal(f.operations('sendMessage').length, 1);
});

test('unbound guard users keep the request, bind in the browser and explicitly recheck the same page', async () => {
  const f = await setup({ flow: 'miniapp' });
  await f.guardJoin('2');
  const answer = await f.check('2');
  assert.equal(answer.body.state, 'unbound');
  assert.equal(answer.body.bind_url, 'https://forum.example');
  assert.equal(f.gate.getEvent('42:100').status, 'awaiting_binding');
  assert.equal(f.operations('sendMessage').length, 0);
  assert.equal(f.operations('declineChatJoinRequest').length, 0);
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 0);
  assert.equal(f.ctx.backing.alarm, f.gate.getEvent('42:100').deadline_at);
  const calls = f.forumCalls.length;
  f.advance(5001); await f.wake();
  assert.equal(f.forumCalls.length, calls, 'waiting for binding never polls the forum');
  f.eligibility.set('2', true);
  assert.equal((await f.check('2')).body.state, 'approved');
});

test('unbound Mini App requests expire at 24 hours without forum polling, messages or audit results', async () => {
  const f = await setup({ flow: 'miniapp', welcome: '欢迎 {username}' });
  await f.guardJoin('2'); await f.check('2');
  const event = f.gate.getEvent('42:100');
  assert.equal(event.deadline_at, event.request_date * 1000 + 86400000);
  const calls = f.forumCalls.length;
  f.setClock(event.deadline_at - 1); await f.wake();
  assert.equal(f.gate.getEvent(event.event_key).status, 'awaiting_binding');
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 0);
  assert.equal(f.ctx.backing.alarm, event.deadline_at);
  f.setClock(event.deadline_at); await f.wake();
  assert.equal(f.operations('answerChatJoinRequestQuery')[0].payload.result, 'decline');
  assert.equal(f.forumCalls.length, calls);
  assert.equal(f.operations('sendMessage').length, 0);
  assert.equal(f.gate.getEvent(event.event_key).status, 'dismissed');
  assert.equal(f.gate.getEvent(event.event_key).reason, '');
  assert.equal(f.gate.getEvent(event.event_key).decision, '');
  assert.deepEqual(f.gate.history({}).items, []);
  assert.deepEqual(f.gate.history({ status: 'dismissed' }).items, []);
  assert.deepEqual((await f.gate.status()).counts, {});
  assert.equal(f.ctx.backing.alarm, null);
  assert.equal((await f.check('2')).body.state, 'expired');
  await f.join('2', 100, event.request_date, { query_id: event.query_id }); await f.wake();
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 1, 'a redelivery cannot repeat the dismissal');
  assert.equal(f.operations('sendChatJoinRequestWebApp').length, 1);
  f.advance(31 * 86400000); await f.gate.cleanup();
  assert.equal(f.gate.getEvent(event.event_key), undefined);
});

test('expired queries fall back to ordinary dismissal and retry rate limits across restarts', async () => {
  const f = await setup({ flow: 'miniapp' });
  await f.guardJoin('2'); await f.check('2');
  f.setClock(f.gate.getEvent('42:100').deadline_at);
  f.queryExpired = true; f.rateLimit = true;
  await f.wake();
  const event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'dismissing');
  assert.equal(event.next_at, f.now() + 60000);
  assert.deepEqual(f.gate.history({}).items, []);
  assert.deepEqual((await f.gate.status()).counts, {});
  assert.equal(f.ctx.backing.alarm, event.next_at);
  f.gate = new TelegramGate(f.ctx, f.env); await f.gate.ready;
  f.setClock(event.next_at - 1); await f.wake();
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  f.setClock(event.next_at); await f.wake();
  assert.equal(f.operations('declineChatJoinRequest').length, 2);
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 1);
  assert.equal(f.gate.getEvent(event.event_key).status, 'dismissed');
  assert.equal(f.ctx.backing.alarm, null);
});

test('forum outages cannot keep queued requests beyond 24 hours, including late webhook deliveries', async () => {
  const f = await setup(); f.forumDown = true;
  await f.join(); await f.wake();
  const deadline = f.gate.getEvent('42:100').deadline_at;
  f.setClock(deadline); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'dismissed');
  f.advance(1000);
  await f.join('2', 101, Math.floor((f.now() - 86400000) / 1000));
  assert.equal(f.ctx.backing.alarm, f.now());
  await f.wake();
  assert.equal(f.gate.getEvent('42:101').status, 'dismissed');
  assert.equal(f.operations('declineChatJoinRequest').length, 2);
  assert.equal(f.ctx.backing.alarm, null);
});

test('upgrading schedules the existing manual backlog and never lets manual retries extend its deadline', async () => {
  const f = await setup(); await f.join('2');
  const event = f.gate.getEvent('42:100');
  f.ctx.backing.db.prepare("UPDATE events SET status='manual',reason='binding_expired',deadline_at=? WHERE event_key=?").run(event.deadline_at + 86400000, event.event_key);
  f.ctx.backing.alarm = null;
  f.setClock(event.deadline_at);
  f.gate = new TelegramGate(f.ctx, f.env); await f.gate.ready;
  assert.equal(f.ctx.backing.alarm, f.now());
  assert.equal(f.gate.getEvent(event.event_key).deadline_at, event.deadline_at);
  assert.equal((await f.control('retry', { event_key: event.event_key })).reply.error, 'event_not_retryable');
  await f.wake();
  assert.equal(f.gate.getEvent(event.event_key).status, 'dismissed');
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
});

test('manual retries within 24 hours keep the original application deadline', async () => {
  const f = await setup({ flow: 'miniapp' });
  await f.guardJoin('2'); await f.check('2');
  const event = f.gate.getEvent('42:100');
  f.advance(12 * 3600000);
  assert.equal((await f.control('retry', { event_key: event.event_key })).reply.ok, true);
  assert.equal(f.gate.getEvent(event.event_key).deadline_at, event.deadline_at);
  await f.wake();
  assert.equal(f.ctx.backing.alarm, event.deadline_at);
});

test('large expired backlogs drain over durable alarms without exposing cleanup records', async () => {
  const f = await setup();
  for (let i = 1; i <= 45; i++) await f.join(String(i), 100 + i);
  f.setClock(f.gate.getEvent('42:101').deadline_at);
  await f.wake();
  assert.ok(f.operations('declineChatJoinRequest').length > 0);
  assert.equal(f.ctx.backing.alarm, f.now());
  assert.deepEqual(f.gate.history({}).items, []);
  assert.deepEqual((await f.gate.status()).counts, {});
  await f.wake();
  assert.equal(f.operations('declineChatJoinRequest').length, 45);
  assert.equal(f.forumCalls.length, 0);
  assert.equal(f.ctx.backing.alarm, null);
});

test('pausing during cleanup stops the remaining tasks until automatic review resumes', async () => {
  const f = await setup(); await f.join('1', 100); await f.join('2', 101);
  f.setClock(f.gate.getEvent('42:100').deadline_at);
  const net = f.gate.net;
  let paused = false;
  f.gate.net = async (url, options) => {
    if (url.endsWith('/declineChatJoinRequest') && !paused) { paused = true; await f.gate.pause(); }
    return net(url, options);
  };
  await f.wake();
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  assert.equal(f.gate.getEvent('42:101').status, 'dismissing');
  assert.equal(f.ctx.backing.alarm, null);
  await f.control('sync'); await f.wake();
  assert.equal(f.operations('declineChatJoinRequest').length, 2);
  assert.equal(f.gate.getEvent('42:101').status, 'dismissed');
  assert.equal(f.ctx.backing.alarm, null);
});

test('a newer application supersedes an old dismissal retry without being declined itself', async () => {
  const f = await setup(); f.forumDown = true;
  await f.join('2'); await f.wake();
  f.setClock(f.gate.getEvent('42:100').deadline_at); f.rateLimit = true;
  await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'dismissing');
  f.advance(1000); await f.join('2', 101);
  f.advance(60000); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'dismissed');
  assert.equal(f.gate.getEvent('42:101').status, 'retry');
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  assert.equal(f.gate.history({}).items.length, 1);
});

test('already closed Telegram requests finish cleanup and completed approvals are never dismissed', async () => {
  const f = await setup(); await f.join(); await f.wake();
  await f.join('2', 101); f.forumDown = true; await f.wake();
  f.setClock(f.gate.getEvent('42:101').deadline_at); f.requestClosed = true;
  await f.wake(); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(f.gate.getEvent('42:101').status, 'dismissed');
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
  assert.deepEqual((await f.gate.status()).counts, { approved: 1 });
  assert.equal(f.gate.history({}).items.length, 1);
  assert.equal(f.ctx.backing.alarm, null);
});

test('uncertain approvals confirmed after expiry preserve membership and send the welcome once', async () => {
  const f = await setup({ welcome: '欢迎 {username}' }); f.ambiguous = true;
  await f.join(); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'retry');
  f.setClock(f.gate.getEvent('42:100').deadline_at);
  await f.wake();
  assert.equal(f.gate.getEvent('42:100').reason, 'membership_confirmed');
  assert.equal(f.operations('declineChatJoinRequest').length, 0);
  assert.equal(f.operations('sendMessage').length, 1);
  await f.wake();
  assert.equal(f.operations('sendMessage').length, 1);
});

test('expiry during an eligibility lookup prevents a late approval', async () => {
  const f = await setup(); await f.join();
  f.setClock(f.gate.getEvent('42:100').deadline_at - 1000);
  f.onEligibility = async () => f.advance(1000);
  await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'dismissed');
  assert.equal(f.operations('approveChatJoinRequest').length, 0);
  assert.equal(f.operations('declineChatJoinRequest').length, 1);
});

test('observe and paused modes do not dismiss pending requests', async () => {
  for (const paused of [false, true]) {
    const f = await setup({ mode: paused ? 'auto' : 'observe' });
    f.forumDown = true; await f.join(); await f.wake();
    if (paused) await f.control('pause');
    f.setClock(f.gate.getEvent('42:100').deadline_at); await f.wake();
    assert.equal(f.gate.getEvent('42:100').status, 'manual');
    assert.equal(f.operations('declineChatJoinRequest').length, 0);
    assert.equal(f.ctx.backing.alarm, null);
  }
});

test('signed Mini App data cannot check another user, chat, request or foreign origin', async () => {
  const f = await setup({ flow: 'miniapp' }); await f.guardJoin();
  assert.equal((await f.check('2')).status, 403);
  assert.equal((await f.check('1', 999)).status, 403);
  assert.equal((await f.check('1', 100, f.initData('1', 100, { chat: '{"id":-100999}' }))).status, 403);
  assert.equal((await f.check('1', 100, undefined, 'https://untrusted.example')).status, 403);
  assert.equal((await f.check('1', 100, f.initData().replace('hash=', 'hash=00'))).status, 401);
  assert.equal(f.forumCalls.length, 0);
  await f.guardJoin('1', 101);
  assert.equal((await f.check('1', 100)).body.state, 'expired');
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 0);
});

test('Mini App retries cannot turn a forum outage into a rejection or bypass a backoff', async () => {
  const f = await setup({ flow: 'miniapp' }); await f.guardJoin(); f.forumDown = true;
  assert.equal((await f.check()).body.state, 'unavailable');
  const event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'retry');
  f.forumDown = false; f.eligibility.set('1', false); f.advance(5001);
  assert.equal((await f.check()).body.state, 'unavailable');
  assert.equal(f.operations('answerChatJoinRequestQuery').length, 0);
  f.setClock(event.next_at + 1);
  assert.equal((await f.check()).body.state, 'unbound');
});

test('missing Guard capability rejects activation; failed page delivery retains the ordinary approval path', async () => {
  const f = await setup({ flow: 'miniapp' });
  f.supportsQueries = false;
  assert.equal((await f.control('sync')).reply.error, 'miniapp_not_enabled');
  f.supportsQueries = true; f.guard = false;
  assert.equal((await f.control('sync')).reply.error, 'guard_bot_required');
  f.guard = true; f.appDeliveryDown = true;
  await f.guardJoin();
  assert.equal(f.gate.getEvent('42:100').query_state, 'queued');
  assert.equal(f.operations('answerChatJoinRequestQuery')[0].payload.result, 'queue');
  f.advance(5001); await f.wake();
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
});

test('expired guard queries recover through member checks and ordinary approval without duplicate welcomes', async () => {
  const f = await setup({ flow: 'miniapp', welcome: '欢迎 {username}' }); f.queryExpired = true;
  await f.guardJoin(); await f.check();
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(f.operations('getChatMember').length, 1);
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.equal(f.operations('sendMessage').length, 1);
  await f.wake(); await f.check();
  assert.equal(f.operations('sendMessage').length, 1);
});

test('welcome templates use complete names, replace IDs and never interpret user text as markup', () => {
  assert.equal(displayUsername({ username: 'Complete_User_Name', first_name: 'Name' }), 'Complete_User_Name');
  assert.equal(displayUsername({ first_name: '名字', last_name: '全名' }), '名字 全名');
  assert.equal(displayUsername({}), '新用户');
  assert.equal(displayUsername({ first_name: '<b>Full Name</b>' }), '<b>Full Name</b>');
  assert.equal(welcomeText('{username} / {userid} / {username}', { display_name: '{userid}', user_id: '12345' }), '{userid} / 12345 / {userid}');
  assert.equal(welcomeText('{username}'.repeat(100), { display_name: '字'.repeat(128), user_id: '1' }).length, 4096);
});

test('welcome deletion survives restart and pause, waits 120 seconds, then stops alarms', async () => {
  const f = await setup({ welcome: '欢迎 {username} ({userid})' });
  await f.join('1', 100, Math.floor(f.now() / 1000), { from: { first_name: 'Full', last_name: 'Name' } }); await f.wake();
  const job = f.ctx.backing.db.prepare('SELECT * FROM welcome_jobs').get();
  assert.equal(job.state, 'delete'); assert.equal(job.next_at, f.now() + 120000);
  assert.equal(f.operations('sendMessage')[0].payload.text, '欢迎 Full Name (1)');
  f.gate = new TelegramGate(f.ctx, f.env); await f.gate.ready;
  await f.control('pause');
  f.setClock(job.next_at - 1); await f.wake(); assert.equal(f.operations('deleteMessage').length, 0);
  f.setClock(job.next_at); await f.wake(); assert.equal(f.operations('deleteMessage').length, 1);
  assert.equal(f.operations('sendMessage').length, 1);
  assert.equal(f.ctx.backing.db.prepare('SELECT state FROM welcome_jobs').get().state, 'done');
  assert.equal(f.ctx.backing.alarm, null);
});

test('welcome rate limits are retried independently and uncertain sends are never repeated', async () => {
  const f = await setup({ welcome: '欢迎 {username}' }); f.welcomeRateLimit = true;
  await f.join(); await f.wake();
  let job = f.ctx.backing.db.prepare('SELECT * FROM welcome_jobs').get();
  assert.equal(f.gate.getEvent('42:100').status, 'approved');
  assert.equal(job.state, 'pending'); assert.equal(job.next_at, f.now() + 60000);
  f.setClock(job.next_at); await f.wake();
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.equal(f.ctx.backing.db.prepare('SELECT state FROM welcome_jobs').get().state, 'delete');
  const g = await setup({ welcome: '欢迎 {username}' }); g.welcomeAmbiguous = true;
  await g.join(); await g.wake(); await g.wake();
  assert.equal(g.operations('sendMessage').length, 1);
  assert.equal(g.ctx.backing.db.prepare('SELECT state FROM welcome_jobs').get().state, 'manual');
  assert.equal(g.ctx.backing.alarm, null);
});

test('deletion failures retry after a restart without repeating approval or welcome', async () => {
  const f = await setup({ welcome: '欢迎 {username}' }); await f.join(); await f.wake();
  f.deleteDown = true; f.advance(120000); await f.wake();
  let job = f.ctx.backing.db.prepare('SELECT * FROM welcome_jobs').get(); assert.equal(job.state, 'delete');
  f.gate = new TelegramGate(f.ctx, f.env); await f.gate.ready;
  f.deleteDown = false; f.setClock(job.next_at); await f.wake();
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.equal(f.operations('sendMessage').length, 1);
  assert.equal(f.operations('deleteMessage').length, 2);
  assert.equal(f.ctx.backing.alarm, null);
});

test('Mini App assets compile, avoid a forum login iframe and use explicit browser navigation', async () => {
  new Script(MINIAPP_JS);
  assert.ok(MINIAPP_JS.includes('tg.openLink('));
  assert.ok(MINIAPP_JS.includes("credentials: 'omit'"));
  const response = await worker.fetch(new Request('https://gate.example/join'), {});
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.ok(!html.includes('<iframe'));
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(response.headers.get('content-security-policy').includes("connect-src 'self'"));
});

test('a crash after approval cannot lose the welcome intent or repeat the approval', async () => {
  const f = await setup({ welcome: '欢迎 {username}' });
  const exec = f.ctx.storage.sql.exec;
  let failed = false;
  f.ctx.storage.sql.exec = (sql, ...params) => {
    if (!failed && sql.startsWith('INSERT OR IGNORE INTO welcome_jobs')) { failed = true; throw new Error('simulated storage interruption'); }
    return exec(sql, ...params);
  };
  await f.join(); await f.wake();
  let event = f.gate.getEvent('42:100');
  assert.equal(event.status, 'retry'); assert.equal(event.ambiguous, 1);
  assert.equal(f.ctx.backing.db.prepare('SELECT COUNT(*) AS count FROM welcome_jobs').get().count, 0);
  f.gate = new TelegramGate(f.ctx, f.env); await f.gate.ready;
  f.setClock(event.next_at + 1); await f.wake();
  assert.equal(f.operations('approveChatJoinRequest').length, 1);
  assert.equal(f.operations('sendMessage').length, 1);
  assert.equal(f.ctx.backing.db.prepare('SELECT state FROM welcome_jobs').get().state, 'delete');
});

test('manual deletion of a welcome is a completed cleanup, not a repeated failure', async () => {
  const f = await setup({ welcome: '欢迎 {username}' }); await f.join(); await f.wake();
  f.alreadyDeleted = true; f.advance(120000); await f.wake();
  assert.equal(f.ctx.backing.db.prepare('SELECT state FROM welcome_jobs').get().state, 'done');
  assert.equal(f.ctx.backing.alarm, null);
});

test('unresolved welcome records remain visible beyond normal retention', async () => {
  const f = await setup({ welcome: '欢迎 {username}' }); f.welcomeAmbiguous = true;
  await f.join(); await f.wake(); f.advance(31 * 86400000); await f.gate.cleanup();
  assert.equal(f.gate.history({}).items.length, 1);
  assert.equal(f.gate.history({}).items[0].welcome_state, 'manual');
});
