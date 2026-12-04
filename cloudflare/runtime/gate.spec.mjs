import { env, exports } from 'cloudflare:workers';
import { reset, runInDurableObject, runDurableObjectAlarm, evictDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { seal, sign, verify } from '../src/protocol.mjs';

const SECRET = 'ab'.repeat(32);
const KEY = 'cd'.repeat(32);
const stub = () => env.TELEGRAM_GATE.get(env.TELEGRAM_GATE.idFromName('usdfan-telegram-v1'));
const cfg = () => ({
  mode: 'auto', source_revision: '1'.repeat(64), generation: 1,
  forum_origin: 'https://forum.example', worker_url: 'https://gate.example',
  bot_token: '42:TEST_SECRET', bot_username: 'usdfan_bot', bot_id: '42',
  chat_id: '-100123', chat_title: '测试群', instruction: '请先绑定', bind_url: 'https://forum.example',
  webhook_secret: 'ef'.repeat(32), activated_at: Math.floor(Date.now() / 1000) * 1000,
});
async function seed() {
  await runInDurableObject(stub(), async (instance, state) => {
    await instance.ready;
    instance.config = cfg();
    await state.storage.put('config', await seal(KEY, instance.config));
  });
}
function application(updateId = 100) {
  return new Request('https://gate.example/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'ef'.repeat(32) },
    body: JSON.stringify({ update_id: updateId, chat_join_request: { chat: { id: -100123 }, from: { id: 1 }, user_chat_id: 1001, date: Math.floor(Date.now() / 1000) } }),
  });
}
// Always drain Durable Object response streams so workerd releases the DO IoContext before eviction/reset.
async function send(req) {
  const res = await exports.default.fetch(req);
  await res.arrayBuffer();
  return res.status;
}
// Shift JS Date.now() +60s ahead of workerd's wall-clock alarm scheduler so immediate
// setAlarm(this.now()) calls do not auto-fire in the background before runDurableObjectAlarm().
beforeEach(() => {
  const ahead = Date.now() + 60000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ahead);
});
afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('Mini App static page is public while forged identity requests cannot inspect applicants', async () => {
  const page = await exports.default.fetch(new Request('https://gate.example/join'));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('已绑定用户无需登录论坛');
  await seed();
  expect(await send(new Request('https://gate.example/join/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ init_data: 'user=%7B%22id%22%3A1%7D&hash=' + '00'.repeat(32) }) }))).toBe(401);
});

it('welcome deletion uses a durable Alarm and survives pause plus eviction', async () => {
  await seed();
  await runInDurableObject(stub(), async (instance, state) => {
    instance.sql.exec("INSERT INTO welcome_jobs(event_key,bot_id,chat_id,text,state,message_id,next_at,deadline_at,updated_at) VALUES('42:100','42','-100123','欢迎','delete',500,?,?,?)", Date.now() - 1, Date.now() + 86400000, Date.now());
    await instance.pause();
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
  await evictDurableObject(stub());
  await runInDurableObject(stub(), instance => {
    instance.net = async (url, options) => {
      expect(url.endsWith('/deleteMessage')).toBe(true);
      expect(JSON.parse(options.body).message_id).toBe(500);
      return Response.json({ ok: true, result: true });
    };
  });
  expect(await runDurableObjectAlarm(stub())).toBe(true);
  await runInDurableObject(stub(), async (instance, state) => {
    expect(Array.from(instance.sql.exec("SELECT state FROM welcome_jobs WHERE event_key='42:100'"))[0].state).toBe('done');
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it('real Durable Object authenticates and persists control replay protection', async () => {
  const e = await sign(SECRET, 'cloud', 'probe', {});
  const request = () => new Request('https://gate.example/control', { method: 'POST', body: JSON.stringify(e) });
  const first = await exports.default.fetch(request());
  expect(first.status).toBe(200);
  const payload = await verify(SECRET, 'cloud_response', (await first.json()).reply, { action: 'probe', nonce: e.nonce });
  expect(payload.data.service).toBe('usdfan-telegram');
  await evictDurableObject(stub());
  expect(await send(request())).toBe(409);
});

it('real storage keeps the encrypted event/config and an Alarm across eviction', async () => {
  await seed();
  expect(await send(application())).toBe(200);
  await runInDurableObject(stub(), async (instance, state) => {
    expect(instance.getEvent('42:100').status).toBe('queued');
    expect(await state.storage.getAlarm()).not.toBeNull();
    expect(JSON.stringify(await state.storage.get('config'))).not.toContain('TEST_SECRET');
  });
  await evictDurableObject(stub());
  await runInDurableObject(stub(), async (instance, state) => {
    await instance.ready;
    expect(instance.getEvent('42:100').status).toBe('queued');
    expect(instance.config.bot_id).toBe('42');
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
});

it('real Alarm defers offline-forum requests and never turns a transport error into a denial', async () => {
  await seed();
  await runInDurableObject(stub(), instance => {
    instance.net = async () => { throw new Error('forum offline'); };
  });
  expect(await send(application())).toBe(200);
  expect(await runDurableObjectAlarm(stub())).toBe(true);
  await runInDurableObject(stub(), async (instance, state) => {
    const event = instance.getEvent('42:100');
    expect(event.status).toBe('retry');
    expect(event.reason).toBe('forum_unavailable');
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
});

it('an expired manual backlog survives eviction and is dismissed without history or counters', async () => {
  await seed();
  expect(await send(application())).toBe(200);
  await runInDurableObject(stub(), async (instance, state) => {
    instance.sql.exec("UPDATE events SET status='manual',reason='binding_expired',request_date=?,deadline_at=? WHERE event_key='42:100'", Math.floor(Date.now() / 1000) - 86401, Date.now() + 86400000);
    await state.storage.deleteAlarm();
  });
  await evictDurableObject(stub());
  await runInDurableObject(stub(), async (instance, state) => {
    await instance.ready;
    expect(await state.storage.getAlarm()).not.toBeNull();
    instance.net = async (url, options) => {
      expect(url.endsWith('/declineChatJoinRequest')).toBe(true);
      expect(JSON.parse(options.body)).toEqual({ chat_id: '-100123', user_id: '1' });
      return Response.json({ ok: true, result: true });
    };
  });
  expect(await runDurableObjectAlarm(stub())).toBe(true);
  await runInDurableObject(stub(), async (instance, state) => {
    expect(instance.getEvent('42:100').status).toBe('dismissed');
    expect(instance.history({}).items).toEqual([]);
    expect((await instance.status()).counts).toEqual({});
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it('real Alarm confirms only one approval for a repeated update', async () => {
  await seed();
  await runInDurableObject(stub(), instance => {
    instance.net = async (url, options) => {
      if (url.startsWith('https://forum.example/')) {
        const e = JSON.parse(JSON.parse(options.body).envelope);
        const payload = await verify(SECRET, 'forum', e, { action: 'telegram_eligibility' });
        const data = { mode: 'auto', source_revision: '1'.repeat(64), items: payload.telegram_ids.map(id => ({ telegram_id: id, eligible: true, reason: 'bound' })) };
        return Response.json({ code: 1, data: { reply: await sign(SECRET, 'forum_response', e.action, { ok: true, data }, { nonce: e.nonce }) } });
      }
      if (url.endsWith('/approveChatJoinRequest')) {
        instance.sql.exec("INSERT INTO nonces(nonce,expires_at) VALUES('approval-sentinel',?)", Date.now() + 100000);
        return Response.json({ ok: true, result: true });
      }
      throw new Error('unexpected request');
    };
  });
  expect(await send(application())).toBe(200);
  expect(await send(application())).toBe(200);
  expect(await runDurableObjectAlarm(stub())).toBe(true);
  expect(await send(application())).toBe(200);
  await runInDurableObject(stub(), async (instance, state) => {
    expect(instance.getEvent('42:100').status).toBe('approved');
    expect(await state.storage.getAlarm()).toBeNull();
  });
});
