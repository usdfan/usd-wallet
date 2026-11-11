import { VERSION, MODULE_PATH, equal, hex, httpsOrigin, json, open, readJson, seal, sign, tgId, verify } from './protocol.mjs';
import { authenticateMiniApp, displayUsername, validQuery, welcomeText } from './miniapp-auth.mjs';

const DAY = 86400000;
const ACTIVE = ['queued', 'retry', 'processing', 'awaiting_binding'];
const TERMINAL = ['approved', 'declined', 'observed', 'closed', 'superseded'];
const ACTIONS = new Set(['probe', 'sync', 'status', 'events', 'retry', 'webhook_register', 'webhook_status', 'webhook_remove', 'pause']);
class GateError extends Error {
  constructor(code, options = {}) { super(code); Object.assign(this, options); }
}
const rows = cursor => Array.from(cursor);
const member = value => ['creator', 'administrator', 'member'].includes(value?.status) || (value?.status === 'restricted' && value.is_member === true);

export class TelegramGate {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.now = env.__now || Date.now;
    // Workers' native fetch requires the global receiver when stored as a method.
    this.net = env.__fetch || globalThis.fetch.bind(globalThis);
    this.config = null;
    this.running = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
        event_key TEXT PRIMARY KEY, bot_id TEXT NOT NULL, update_id INTEGER NOT NULL,
        chat_id TEXT NOT NULL, user_id TEXT NOT NULL, user_chat_id TEXT NOT NULL,
        request_date INTEGER NOT NULL, received_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', decision TEXT NOT NULL DEFAULT '',
        notified INTEGER NOT NULL DEFAULT 0, ambiguous INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS events_due ON events(status,next_at);
      CREATE INDEX IF NOT EXISTS events_deadline ON events(status,deadline_at);
      CREATE INDEX IF NOT EXISTS events_user ON events(bot_id,chat_id,user_id,request_date,update_id);
      CREATE INDEX IF NOT EXISTS events_history ON events(updated_at,event_key);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS nonces_expiry ON nonces(expires_at);`);
      // Upgrade the existing SQLite object in place; namespace and object identity stay stable.
      const columns = new Set(rows(this.sql.exec('PRAGMA table_info(events)')).map(column => column.name));
      for (const [name, definition] of Object.entries({ query_id: "TEXT NOT NULL DEFAULT ''", query_state: "TEXT NOT NULL DEFAULT ''", display_name: "TEXT NOT NULL DEFAULT ''", app_checked_at: 'INTEGER NOT NULL DEFAULT 0' })) {
        if (!columns.has(name)) this.sql.exec('ALTER TABLE events ADD COLUMN ' + name + ' ' + definition);
      }
      this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS events_query ON events(bot_id,query_id) WHERE query_id<>'';
      CREATE TABLE IF NOT EXISTS welcome_jobs (
        event_key TEXT PRIMARY KEY, bot_id TEXT NOT NULL, chat_id TEXT NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL, message_id INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS welcome_due ON welcome_jobs(state,next_at);`);
      const stored = await ctx.storage.get('config');
      if (stored) this.config = await open(env.CONFIG_ENCRYPTION_KEY, stored);
      this.capDeadlines();
      // A crash might occur after Telegram received an operation but before its result was saved.
      this.sql.exec("UPDATE events SET status='retry',ambiguous=1,next_at=?,reason='restart_recovery' WHERE status='processing'", this.now());
      this.sql.exec("UPDATE events SET query_state='queued' WHERE query_state='opening'");
      this.sql.exec("UPDATE welcome_jobs SET state='manual',reason='delivery_unknown',updated_at=? WHERE state='sending'", this.now());
      await this.ensureAlarm();
    });
  }

  async fetch(request) {
    await this.ready;
    const path = new URL(request.url).pathname;
    if (path === '/telegram/webhook') return this.webhook(request);
    if (path === '/join/check') return this.miniAppCheck(request);
    if (path !== '/control' || request.method !== 'POST') return json({ error: 'not_found' }, 404);
    let e;
    let authenticated = false;
    try {
      e = await readJson(request);
      const payload = await verify(this.env.BRIDGE_SECRET, 'cloud', e, { now: this.now() });
      authenticated = true;
      if (!ACTIONS.has(e.action)) throw new GateError('unknown_action');
      await this.ctx.storage.transaction(async () => {
        if (rows(this.sql.exec('SELECT nonce FROM nonces WHERE nonce=?', e.nonce)).length) throw new GateError('replayed_request');
        this.sql.exec('INSERT INTO nonces(nonce,expires_at) VALUES(?,?)', e.nonce, this.now() + 600000);
      });
      const data = await this.control(e.action, payload, request);
      const reply = await sign(this.env.BRIDGE_SECRET, 'cloud_response', e.action, { ok: true, data }, { now: this.now(), nonce: e.nonce });
      return json({ reply });
    } catch (error) {
      const code = error instanceof GateError ? error.message : 'request_failed';
      if (!authenticated || !e || !ACTIONS.has(e.action) || !/^[a-f0-9]{32}$/.test(e.nonce || '')) return json({ error: 'unauthorized' }, 401);
      const reply = await sign(this.env.BRIDGE_SECRET, 'cloud_response', e.action, { ok: false, error: code }, { now: this.now(), nonce: e.nonce });
      return json({ reply }, code === 'replayed_request' ? 409 : 503);
    }
  }

  async control(action, payload, request) {
    switch (action) {
      case 'probe': return { service: 'usdfan-telegram', version: VERSION, features: ['miniapp_v1', 'welcome_v1'], forum_origin: httpsOrigin(this.env.FORUM_ORIGIN) };
      case 'sync': {
        const config = await this.forum('telegram_runtime_config', {});
        await this.applyConfig(config, new URL(request.url).origin);
        if (this.config.mode === 'off') await this.removeWebhook();
        else await this.registerWebhook();
        return this.status();
      }
      case 'status': await this.ensureAlarm(); await this.cleanup(); return this.status();
      case 'events': return this.history(payload);
      case 'retry': {
        if (!/^[0-9]+:[0-9]+$/.test(payload.event_key || '')) throw new GateError('invalid_event');
        const event = this.getEvent(payload.event_key);
        if (!event || !['manual', 'retry', 'awaiting_binding'].includes(event.status)) throw new GateError('event_not_retryable');
        if (!this.config || this.config.mode === 'off' || event.bot_id !== this.config.bot_id || event.chat_id !== this.config.chat_id) throw new GateError('configuration_inactive');
        const newer = rows(this.sql.exec('SELECT event_key FROM events WHERE bot_id=? AND chat_id=? AND user_id=? AND (request_date>? OR (request_date=? AND update_id>?)) LIMIT 1', event.bot_id, event.chat_id, event.user_id, event.request_date, event.request_date, event.update_id));
        if (newer.length) {
          this.sql.exec("UPDATE events SET status='superseded',reason='newer_request_exists',updated_at=? WHERE event_key=?", this.now(), event.event_key);
          throw new GateError('event_superseded');
        }
        if (event.request_date * 1000 + DAY <= this.now()) { await this.ensureAlarm(); throw new GateError('event_not_retryable'); }
        await this.ctx.storage.transaction(async () => {
          this.sql.exec("UPDATE events SET status='retry',next_at=?,deadline_at=?,reason='manual_retry',attempts=0 WHERE event_key=?", this.now(), event.request_date * 1000 + DAY, event.event_key);
          await this.ensureAlarm();
        });
        return { scheduled: true };
      }
      case 'webhook_register': await this.registerWebhook(); return this.webhookStatus();
      case 'webhook_status': return this.webhookStatus();
      case 'webhook_remove': await this.pause(); return this.removeWebhook();
      case 'pause': await this.pause(); return this.removeWebhook();
      default: throw new GateError('unknown_action');
    }
  }

  async forum(action, payload) {
    const origin = httpsOrigin(this.env.FORUM_ORIGIN);
    const e = await sign(this.env.BRIDGE_SECRET, 'forum', action, payload, { now: this.now() });
    let response, body;
    try {
      // Workers supports follow/manual only. A 3xx response fails the success check.
      response = await this.net(origin + MODULE_PATH + action, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope: JSON.stringify(e) }),
      });
      body = await response.json();
      if (!response.ok || body.code !== 1) throw new Error();
      const data = await verify(this.env.BRIDGE_SECRET, 'forum_response', body.data?.reply, { now: this.now(), action, nonce: e.nonce });
      if (data.ok !== true) throw new Error();
      return data.data;
    } catch { throw new GateError('forum_unavailable'); }
  }

  async telegram(method, payload = {}, token = this.config?.bot_token, timeout = 10000) {
    if (!/^\d+:[a-zA-Z0-9_-]+$/.test(token || '')) throw new GateError('bot_not_configured');
    let response, result;
    try {
      response = await this.net('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      result = await response.json();
    } catch { throw new GateError('telegram_transport', { ambiguous: true }); }
    if (result.ok === true && response.ok) return result.result;
    const description = String(result.description || '');
    throw new GateError(result.error_code === 429 ? 'telegram_rate_limited' : result.error_code === 401 ? 'bot_token_invalid' : result.error_code === 403 ? 'telegram_permission_denied' : 'telegram_rejected', {
      retryAfter: Math.min(86400, Math.max(0, Number(result.parameters?.retry_after) || 0)),
      closed: /HIDE_REQUESTER_MISSING|USER_ALREADY_PARTICIPANT|join request.*(not found|missing)|USER_NOT_PARTICIPANT/i.test(description),
      queryExpired: /QUERY_ID_INVALID|QUERY_TOO_OLD|QUERY_ID_TOO_OLD|JOIN_REQUEST_QUERY.*(INVALID|EXPIRED|TOO_OLD)|query (is too old|.*expired)/i.test(description),
      messageMissing: /message to delete not found|MESSAGE_ID_INVALID/i.test(description),
      ambiguous: response.status >= 500,
    });
  }

  async applyConfig(source, origin = this.config?.worker_url) {
    if (!source || !['off', 'observe', 'auto'].includes(source.mode) || !/^[a-f0-9]{64}$/.test(source.source_revision || '')) throw new GateError('invalid_configuration');
    if (httpsOrigin(source.forum_origin) !== httpsOrigin(this.env.FORUM_ORIGIN) || httpsOrigin(source.worker_url) !== httpsOrigin(origin)) throw new GateError('origin_mismatch');
    if (typeof source.instruction !== 'string' || source.instruction.length > 1500) throw new GateError('invalid_instruction');
    const bind = new URL(source.bind_url);
    if (bind.protocol !== 'https:' || bind.username || bind.password || bind.origin !== httpsOrigin(this.env.FORUM_ORIGIN)) throw new GateError('invalid_binding_url');
    const next = { ...source };
    next.join_flow = source.join_flow || 'legacy';
    next.welcome_template = source.welcome_template || '';
    if (!['legacy', 'miniapp'].includes(next.join_flow) || typeof next.welcome_template !== 'string' || Array.from(next.welcome_template).length > 1000) throw new GateError('invalid_configuration');
    if (!Number.isSafeInteger(next.generation) || next.generation < 0) throw new GateError('invalid_configuration');
    if (this.config && next.generation < this.config.generation) throw new GateError('stale_configuration');
    const me = await this.telegram('getMe', {}, next.bot_token);
    next.bot_id = tgId(me.id);
    next.miniapp_supported = me.supports_join_request_queries === true;
    if (String(next.bot_username || '').replace(/^@/, '').toLowerCase() !== String(me.username || '').toLowerCase()) throw new GateError('bot_username_mismatch');
    if (this.config && this.config.bot_id !== next.bot_id && (this.config.mode !== 'off' || next.mode !== 'off')) throw new GateError('bot_changed_pause_first');
    if (next.mode !== 'off' || next.group) {
      if (!/^@[a-zA-Z0-9_]{5,32}$/.test(next.group || '')) tgId(next.group, true);
      const chat = await this.telegram('getChat', { chat_id: next.group }, next.bot_token);
      if (chat.type !== 'supergroup') throw new GateError('supergroup_required');
      next.chat_id = tgId(chat.id, true);
      next.chat_title = String(chat.title || '').slice(0, 120);
      next.chat_username = /^[a-zA-Z0-9_]{5,32}$/.test(chat.username || '') ? chat.username : /^@[a-zA-Z0-9_]{5,32}$/.test(next.group) ? next.group.slice(1) : '';
      next.guard_configured = String(chat.guard_bot?.id) === next.bot_id;
      const rights = await this.telegram('getChatMember', { chat_id: next.chat_id, user_id: next.bot_id }, next.bot_token);
      if (rights.status !== 'administrator' || rights.can_invite_users !== true) throw new GateError('invite_permission_required');
      if (next.mode === 'auto' && (chat.join_by_request !== true || chat.join_to_send_messages !== true)) throw new GateError('group_approval_required');
      if (next.mode !== 'off' && next.join_flow === 'miniapp') {
        if (!next.miniapp_supported) throw new GateError('miniapp_not_enabled');
        if (!next.guard_configured) throw new GateError('guard_bot_required');
      }
    } else { next.chat_id = ''; next.chat_title = ''; next.chat_username = ''; next.guard_configured = false; }
    const changedGate = !this.config || this.config.bot_id !== next.bot_id || this.config.chat_id !== next.chat_id || this.config.mode !== next.mode || (this.config.join_flow || 'legacy') !== next.join_flow;
    next.activated_at = next.mode === 'auto' ? (changedGate ? Math.floor(this.now() / 1000) * 1000 : this.config.activated_at) : 0;
    next.webhook_secret = this.config?.bot_id === next.bot_id ? this.config.webhook_secret : hex(crypto.getRandomValues(new Uint8Array(32)));
    const encrypted = await seal(this.env.CONFIG_ENCRYPTION_KEY, next);
    await this.ctx.storage.transaction(async () => {
      if (this.config && next.generation < this.config.generation) throw new GateError('stale_configuration');
      if (changedGate) this.sql.exec("UPDATE events SET status='manual',reason='configuration_changed',updated_at=? WHERE status IN ('queued','retry','processing','awaiting_binding')", this.now());
      await this.ctx.storage.put('config', encrypted);
      await this.ctx.storage.delete('alert');
    });
    this.config = next;
    this.capDeadlines();
    await this.ensureAlarm();
  }

  async pause() {
    if (!this.config) return;
    const next = { ...this.config, mode: 'off', activated_at: 0 };
    const encrypted = await seal(this.env.CONFIG_ENCRYPTION_KEY, next);
    await this.ctx.storage.transaction(async () => {
      this.sql.exec("UPDATE events SET status='manual',reason='paused',updated_at=? WHERE status IN ('queued','retry','processing','awaiting_binding')", this.now());
      await this.ctx.storage.put('config', encrypted);
      await this.ctx.storage.deleteAlarm();
    });
    this.config = next;
    await this.ensureAlarm();
  }

  webhookUrl() { return this.config.worker_url + '/telegram/webhook'; }
  async webhookStatus() {
    if (!this.config) throw new GateError('configuration_required');
    const info = await this.telegram('getWebhookInfo');
    return { configured: Boolean(info.url), owned: info.url === this.webhookUrl(), foreign: Boolean(info.url) && info.url !== this.webhookUrl(), pending_update_count: info.pending_update_count || 0, last_error_at: info.last_error_date || null, delivery_error: Boolean(info.last_error_message) };
  }
  async registerWebhook() {
    if (!this.config || this.config.mode === 'off') throw new GateError('configuration_inactive');
    const info = await this.webhookStatus();
    if (info.foreign) throw new GateError('foreign_webhook');
    await this.telegram('setWebhook', { url: this.webhookUrl(), secret_token: this.config.webhook_secret, allowed_updates: ['chat_join_request', 'my_chat_member'], max_connections: 1, drop_pending_updates: false });
  }
  async removeWebhook() {
    if (!this.config) return { removed: false };
    const info = await this.webhookStatus();
    if (info.foreign) throw new GateError('foreign_webhook');
    if (info.owned) await this.telegram('deleteWebhook', { drop_pending_updates: false });
    return { removed: info.owned };
  }

  async webhook(request) {
    const cfg = this.config;
    if (!cfg) return json({ error: 'not_ready' }, 503);
    if (!equal(request.headers.get('x-telegram-bot-api-secret-token'), cfg.webhook_secret)) return json({ error: 'unauthorized' }, 403);
    try {
      const update = await readJson(request);
      if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) return json({ error: 'invalid_update' }, 400);
      if (update.my_chat_member) {
        const changed = update.my_chat_member;
        if (String(changed.chat?.id) === cfg.chat_id && String(changed.new_chat_member?.user?.id) === cfg.bot_id
            && (changed.new_chat_member.status !== 'administrator' || changed.new_chat_member.can_invite_users !== true)) {
          await this.pause();
          await this.ctx.storage.put('alert', 'invite_permission_lost');
        }
        return json({ ok: true });
      }
      const req = update.chat_join_request;
      if (!req || cfg.mode === 'off' || String(req.chat?.id) !== cfg.chat_id) return json({ ok: true });
      const user = tgId(req.from?.id);
      const userChat = req.user_chat_id == null ? '' : tgId(req.user_chat_id);
      if (!Number.isSafeInteger(req.date) || req.date <= 0 || req.date * 1000 > this.now() + 300000) return json({ error: 'invalid_date' }, 400);
      const query = cfg.join_flow === 'miniapp' && validQuery(req.query_id) ? req.query_id : '';
      const key = cfg.bot_id + ':' + update.update_id;
      let created = false;
      await this.ctx.storage.transaction(async () => {
        if (this.getEvent(key)) { await this.ensureAlarm(); return; }
        const latest = rows(this.sql.exec('SELECT request_date,update_id FROM events WHERE bot_id=? AND chat_id=? AND user_id=? ORDER BY request_date DESC,update_id DESC LIMIT 1', cfg.bot_id, cfg.chat_id, user))[0];
        const old = latest && (req.date < latest.request_date || (req.date === latest.request_date && update.update_id < latest.update_id));
        const beforeActivation = cfg.mode === 'auto' && req.date * 1000 < cfg.activated_at;
        const stale = this.now() - req.date * 1000 > DAY;
        const status = old ? 'superseded' : beforeActivation || stale ? 'manual' : 'queued';
        const reason = old ? 'newer_request_exists' : beforeActivation ? 'before_activation' : stale ? 'old_request' : '';
        this.sql.exec('INSERT INTO events(event_key,bot_id,update_id,chat_id,user_id,user_chat_id,request_date,received_at,deadline_at,updated_at,status,next_at,reason,query_id,query_state,display_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', key, cfg.bot_id, update.update_id, cfg.chat_id, user, userChat, req.date, this.now(), req.date * 1000 + DAY, this.now(), status, this.now() + (query ? 5000 : 0), reason, query, query ? 'new' : '', displayUsername(req.from));
        created = true;
        if (!old) this.sql.exec("UPDATE events SET status='superseded',reason='newer_request_exists',updated_at=? WHERE bot_id=? AND chat_id=? AND user_id=? AND event_key<>? AND status IN ('queued','retry','processing','awaiting_binding')", this.now(), cfg.bot_id, cfg.chat_id, user, key);
        await this.ensureAlarm();
      });
      // Guard queries require an answer or a Web App within ten seconds. Persist first,
      // then open the small page without waiting for the forum qualification lookup.
      if (created && query) await this.openJoinApp(this.getEvent(key), cfg);
      await this.cleanup();
      return json({ ok: true });
    } catch {
      // Both the event and its alarm must be durable before acknowledging Telegram.
      return json({ error: 'temporarily_unavailable' }, 503);
    }
  }

  async openJoinApp(event, cfg) {
    if (event.status !== 'queued' || this.now() - event.request_date * 1000 > 8000) {
      this.sql.exec("UPDATE events SET query_state='queued' WHERE event_key=?", event.event_key);
      return;
    }
    this.sql.exec("UPDATE events SET query_state='opening' WHERE event_key=? AND query_state='new'", event.event_key);
    try {
      await this.telegram('sendChatJoinRequestWebApp', { chat_join_request_query_id: event.query_id, web_app_url: cfg.worker_url + '/join' }, cfg.bot_token, 4000);
      this.sql.exec("UPDATE events SET query_state='open' WHERE event_key=? AND query_state='opening'", event.event_key);
    } catch {
      this.sql.exec("UPDATE events SET query_state='queued' WHERE event_key=? AND query_state='opening'", event.event_key);
      if (this.now() - event.request_date * 1000 < 8500) {
        try { await this.telegram('answerChatJoinRequestQuery', { chat_join_request_query_id: event.query_id, result: 'queue' }, cfg.bot_token, 1500); } catch { /* Keep the durable ordinary request for recovery. */ }
      }
    }
  }

  appResult(event, override) {
    const descriptions = {
      pending: ['正在核验入群资格', '正在确认绑定及账号状态。请稍后重新检查。'],
      unbound: ['请先绑定 Telegram', this.config.instruction],
      approved: ['入群审核已通过', '欢迎加入 USD.FAN。你可以返回群聊继续交流。'],
      declined: ['暂时无法加入本群', '当前论坛账号不符合入群条件，请联系论坛管理员。'],
      unavailable: ['暂时无法核验', '论坛或 Telegram 暂时无法连接，申请已保留，请稍后重新检查。'],
      manual: ['等待管理员处理', '当前申请需要管理员核对，请稍后查看群内通知。'],
      expired: ['请重新申请入群', '这次申请已结束或已被更新的申请替代，请返回群聊重新申请。'],
      paused: ['自动审核尚未开启', '管理员尚未开启自动审核，请稍后再试。'],
    };
    let state = override || (event.status === 'approved' || event.reason === 'membership_confirmed' ? 'approved'
      : event.status === 'awaiting_binding' ? 'unbound' : event.status === 'declined' ? 'declined'
        : event.status === 'manual' || event.status === 'observed' ? 'manual'
          : ['closed', 'superseded', 'dismissing', 'dismissed'].includes(event.status) ? 'expired' : event.status === 'retry' ? 'unavailable' : 'pending');
    if (!this.config || this.config.mode === 'off') state = 'paused';
    const [title, description] = descriptions[state];
    return json({ state, title, description, user_label: event.display_name || '',
      bind_url: state === 'unbound' ? this.config.bind_url : '',
      chat_url: this.config.chat_username ? 'https://t.me/' + this.config.chat_username : '' });
  }

  async miniAppCheck(request) {
    if (!this.config) return json({ state: 'paused', title: '审核尚未配置', description: '请稍后再试。' }, 503);
    const origin = request.headers.get('origin');
    if (origin && origin !== this.config.worker_url) return json({ error: 'unauthorized' }, 403);
    let identity;
    try {
      const body = await readJson(request);
      identity = await authenticateMiniApp(body.init_data, this.config.bot_token, this.now());
    } catch {
      return json({ state: 'expired', title: '审核页面已失效', description: '请通过 Telegram 重新申请入群，打开新的审核页。' }, 401);
    }
    let event = rows(this.sql.exec('SELECT * FROM events WHERE bot_id=? AND query_id=?', this.config.bot_id, identity.query_id))[0];
    if (!event || event.user_id !== identity.user_id || event.chat_id !== identity.chat_id || event.chat_id !== this.config.chat_id) return json({ error: 'unauthorized' }, 403);
    if (this.config.join_flow !== 'miniapp' || this.config.mode === 'off') return this.appResult(event, 'paused');
    if (!['queued', 'retry', 'processing', 'awaiting_binding'].includes(event.status)) return this.appResult(event);
    if (event.deadline_at <= this.now()) { await this.run(); return this.appResult(this.getEvent(event.event_key)); }
    if (event.app_checked_at && this.now() - event.app_checked_at < 5000) return this.appResult(event);
    this.sql.exec('UPDATE events SET app_checked_at=? WHERE event_key=?', this.now(), event.event_key);
    // Only an explicit user retry resumes an unbound request. Never periodically poll binding.
    if (event.status === 'awaiting_binding') this.sql.exec("UPDATE events SET status='queued',next_at=?,updated_at=? WHERE event_key=? AND status='awaiting_binding'", this.now(), this.now(), event.event_key);
    else if (event.status === 'queued') this.sql.exec('UPDATE events SET next_at=? WHERE event_key=?', this.now(), event.event_key);
    // Preserve the backoff on infrastructure failures; button presses cannot defeat rate limits.
    await this.ensureAlarm();
    await this.run(event.event_key);
    event = this.getEvent(event.event_key);
    return this.appResult(event);
  }

  getEvent(key) { return rows(this.sql.exec('SELECT * FROM events WHERE event_key=?', key))[0]; }
  live(event, revision) {
    const current = this.getEvent(event.event_key);
    return current?.status === 'processing' && this.config?.mode !== 'off' && this.config?.source_revision === revision
      && event.bot_id === this.config.bot_id && event.chat_id === this.config.chat_id && event.deadline_at > this.now();
  }
  async finish(event, status, reason = '', decision = event.decision || '') {
    await this.ctx.storage.transaction(async () => {
      this.sql.exec("UPDATE events SET status=?,reason=?,decision=?,ambiguous=0,updated_at=? WHERE event_key=? AND status='processing'", status, reason, decision, this.now(), event.event_key);
      if (status === 'awaiting_binding') this.sql.exec('UPDATE events SET next_at=deadline_at WHERE event_key=?', event.event_key);
      if (status === 'approved' || (status === 'closed' && reason === 'membership_confirmed' && decision === 'approve')) await this.scheduleWelcome(event, this.config);
    });
  }
  retry(event, error) {
    const current = this.getEvent(event.event_key);
    if (current?.status !== 'processing') return;
    const code = error instanceof GateError ? error.message : 'processing_failed';
    const delay = Math.max(Math.min(1800000, 15000 * 2 ** Math.min(16, Math.max(0, current.attempts - 1))), (error.retryAfter || 0) * 1000);
    this.sql.exec("UPDATE events SET status='retry',reason=?,next_at=?,ambiguous=?,updated_at=? WHERE event_key=? AND status='processing'", code, Math.min(this.now() + delay, current.deadline_at), error.ambiguous === true ? 1 : current.ambiguous, this.now(), event.event_key);
  }
  capDeadlines() {
    if (this.config?.mode !== 'auto') return;
    this.sql.exec("UPDATE events SET deadline_at=MIN(deadline_at,request_date*1000+?) WHERE bot_id=? AND chat_id=? AND status IN ('queued','retry','processing','awaiting_binding','manual')", DAY, this.config.bot_id, this.config.chat_id);
  }
  async ensureAlarm() {
    const approval = this.config && this.config.mode !== 'off' ? rows(this.sql.exec("SELECT MIN(CASE WHEN status='dismissing' THEN next_at WHEN status='manual' THEN deadline_at ELSE MIN(deadline_at,CASE WHEN status='processing' THEN updated_at+60000 ELSE next_at END) END) AS due FROM events WHERE bot_id=? AND chat_id=? AND (status IN ('queued','retry','processing','awaiting_binding') OR (? AND status IN ('manual','dismissing')))", this.config.bot_id, this.config.chat_id, this.config.mode === 'auto' ? 1 : 0))[0]?.due : null;
    const messages = rows(this.sql.exec("SELECT MIN(next_at) AS due FROM welcome_jobs WHERE state IN ('pending','delete')"))[0]?.due;
    const due = [approval, messages].filter(value => value != null).sort((a, b) => a - b)[0];
    if (due == null || !this.config) { await this.ctx.storage.deleteAlarm(); return; }
    const at = Math.max(this.now(), due);
    const existing = await this.ctx.storage.getAlarm();
    if (existing == null || existing > at) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    await this.ready;
    return this.run();
  }
  async run(focus = '') {
    if (this.running) { await this.running; return; }
    this.running = this.runWork(focus);
    try { await this.running; } finally { this.running = null; }
  }
  async runWork(focus) {
    try {
      // This recovery wakeup is replaced with the next actual due time after processing.
      await this.ctx.storage.setAlarm(this.now() + 60000);
      this.sql.exec("UPDATE events SET status='retry',ambiguous=1,next_at=? WHERE status='processing' AND updated_at<=?", this.now(), this.now() - 60000);
      await this.processDismissals();
      const cfg = this.config;
      const batch = cfg && cfg.mode !== 'off' ? rows(this.sql.exec("SELECT * FROM events WHERE status IN ('queued','retry') AND next_at<=? ORDER BY (event_key=?) DESC,next_at,received_at LIMIT 20", this.now(), focus)) : [];
      const work = [];
      for (const event of batch) {
        if (event.deadline_at <= this.now() || event.bot_id !== cfg.bot_id || event.chat_id !== cfg.chat_id) {
          this.sql.exec("UPDATE events SET status='manual',reason='expired_or_configuration_changed',updated_at=? WHERE event_key=?", this.now(), event.event_key);
          continue;
        }
        this.sql.exec("UPDATE events SET status='processing',attempts=attempts+1,updated_at=? WHERE event_key=?", this.now(), event.event_key);
        work.push(this.getEvent(event.event_key));
      }
      if (work.length) {
        try {
          const answer = await this.forum('telegram_eligibility', { telegram_ids: [...new Set(work.map(e => e.user_id))], source_revision: cfg.source_revision });
          if (!answer || !Array.isArray(answer.items) || !/^[a-f0-9]{64}$/.test(answer.source_revision || '')) throw new GateError('forum_invalid_response');
          if (answer.source_revision !== cfg.source_revision) {
            await this.applyConfig(await this.forum('telegram_runtime_config', {}));
            throw new GateError('configuration_changed');
          }
          const answers = new Map(answer.items.map(item => [item.telegram_id, item]));
          const checkedAt = this.now();
          for (const event of work) {
            if (!this.live(event, cfg.source_revision)) continue;
            if (this.now() - checkedAt > 30000) { this.retry(event, new GateError('eligibility_expired')); continue; }
            const result = answers.get(event.user_id);
            if (!result || typeof result.eligible !== 'boolean' || answer.mode !== cfg.mode) { this.retry(event, new GateError('forum_invalid_response')); continue; }
            try { await this.process(event, result, cfg, checkedAt); } catch (error) { this.retry(event, error); }
          }
        } catch (error) { for (const event of work) this.retry(event, error); }
      }
      await this.processDismissals();
      await this.processWelcomes();
      // Replace the safety wakeup, including removing it when there is no work.
      await this.ctx.storage.deleteAlarm();
      await this.ensureAlarm();
      await this.cleanup();
    } catch {
      // Explicit rescheduling survives outages longer than the platform's six automatic retries.
      await this.ctx.storage.setAlarm(this.now() + 15000);
    }
  }

  async processDismissals() {
    const cfg = this.config;
    if (cfg?.mode !== 'auto') return;
    this.sql.exec("UPDATE events SET status='dismissing',reason='',attempts=0,next_at=?,updated_at=? WHERE bot_id=? AND chat_id=? AND status IN ('queued','retry','processing','awaiting_binding','manual') AND deadline_at<=?", this.now(), this.now(), cfg.bot_id, cfg.chat_id, this.now());
    const due = rows(this.sql.exec("SELECT * FROM events WHERE bot_id=? AND chat_id=? AND status='dismissing' AND next_at<=? ORDER BY next_at,received_at LIMIT 20", cfg.bot_id, cfg.chat_id, this.now()));
    for (const event of due) {
      const configured = () => this.config?.mode === 'auto' && this.config.source_revision === cfg.source_revision;
      const live = () => this.getEvent(event.event_key)?.status === 'dismissing' && configured()
        && !rows(this.sql.exec('SELECT event_key FROM events WHERE bot_id=? AND chat_id=? AND user_id=? AND (request_date>? OR (request_date=? AND update_id>?)) LIMIT 1', event.bot_id, event.chat_id, event.user_id, event.request_date, event.request_date, event.update_id)).length;
      if (!configured()) return;
      if (!live()) { this.forgetDismissal(event); continue; }
      try {
        // A timed-out approval may already have succeeded. Preserve that result and its welcome.
        if (event.ambiguous && event.decision === 'approve') {
          const current = await this.telegram('getChatMember', { chat_id: event.chat_id, user_id: event.user_id });
          if (!live()) continue;
          if (member(current)) {
            this.sql.exec("UPDATE events SET status='processing' WHERE event_key=? AND status='dismissing'", event.event_key);
            await this.finish(event, 'closed', 'membership_confirmed');
            continue;
          }
        }
        if (!live()) continue;
        if (event.query_id && ['opening', 'open'].includes(event.query_state)) {
          try {
            await this.telegram('answerChatJoinRequestQuery', { chat_join_request_query_id: event.query_id, result: 'decline' });
          } catch (error) {
            if (!error.queryExpired) throw error;
            if (!live()) continue;
            this.sql.exec("UPDATE events SET query_state='queued' WHERE event_key=? AND status='dismissing'", event.event_key);
            await this.telegram('declineChatJoinRequest', { chat_id: event.chat_id, user_id: event.user_id });
          }
        } else {
          await this.telegram('declineChatJoinRequest', { chat_id: event.chat_id, user_id: event.user_id });
        }
        this.forgetDismissal(event);
      } catch (error) {
        if (error.closed) { this.forgetDismissal(event); continue; }
        const delay = Math.max(Math.min(1800000, 15000 * 2 ** Math.min(7, event.attempts)), (error.retryAfter || 0) * 1000);
        this.sql.exec("UPDATE events SET attempts=attempts+1,next_at=?,updated_at=? WHERE event_key=? AND status='dismissing'", this.now() + delay, this.now(), event.event_key);
      }
    }
  }

  forgetDismissal(event) {
    // Keep only the internal receipt needed for webhook deduplication and request ordering.
    // No dismissal audit entry, error, notification or counter is exposed to administrators.
    this.sql.exec("UPDATE events SET status='dismissed',reason='',decision='',attempts=0,ambiguous=0,user_chat_id='',display_name='',query_state='',app_checked_at=0,notified=0,next_at=0,updated_at=? WHERE event_key=? AND status='dismissing'", this.now(), event.event_key);
  }

  async process(event, result, cfg, checkedAt) {
    if (cfg.mode === 'observe') { await this.finish(event, 'observed', result.reason || '', result.eligible ? 'approve' : 'decline'); return; }
    if (event.ambiguous) {
      const current = await this.telegram('getChatMember', { chat_id: event.chat_id, user_id: event.user_id });
      if (!this.live(event, cfg.source_revision)) return;
      if (member(current)) { await this.finish(event, 'closed', 'membership_confirmed'); return; }
      if (current.status === 'kicked') { await this.finish(event, 'closed', 'telegram_banned'); return; }
    }
    const decision = result.eligible ? 'approve' : 'decline';
    if (!result.eligible && result.reason === 'unbound' && event.query_id && ['opening', 'open'].includes(event.query_state)) {
      await this.finish(event, 'awaiting_binding', 'unbound', ''); return;
    }
    if (!result.eligible && result.reason === 'unbound' && !event.notified && event.user_chat_id && this.now() - event.request_date * 1000 < 290000) {
      // Mark before sending: a network timeout must not cause repeated private messages.
      this.sql.exec('UPDATE events SET notified=1 WHERE event_key=?', event.event_key);
      try { await this.telegram('sendMessage', { chat_id: event.user_chat_id, text: cfg.instruction + '\n' + cfg.bind_url, link_preview_options: { is_disabled: true } }); } catch { /* Guidance is best effort. */ }
    }
    if (!this.live(event, cfg.source_revision)) return;
    if (this.now() - checkedAt > 30000) throw new GateError('eligibility_expired');
    this.sql.exec('UPDATE events SET decision=?,ambiguous=1,updated_at=? WHERE event_key=?', decision, this.now(), event.event_key);
    try {
      if (event.query_id && ['opening', 'open'].includes(event.query_state)) {
        try {
          await this.telegram('answerChatJoinRequestQuery', { chat_join_request_query_id: event.query_id, result: decision });
          this.sql.exec("UPDATE events SET query_state='resolved' WHERE event_key=?", event.event_key);
        } catch (error) {
          if (!error.queryExpired) throw error;
          const current = await this.telegram('getChatMember', { chat_id: event.chat_id, user_id: event.user_id });
          if (!this.live(event, cfg.source_revision)) return;
          if (member(current)) { await this.finish(event, 'closed', 'membership_confirmed', decision); return; }
          if (current.status === 'kicked') { await this.finish(event, 'closed', 'telegram_banned', decision); return; }
          this.sql.exec("UPDATE events SET query_state='queued' WHERE event_key=?", event.event_key);
          if (this.now() - checkedAt > 30000) throw new GateError('eligibility_expired');
          await this.telegram(result.eligible ? 'approveChatJoinRequest' : 'declineChatJoinRequest', { chat_id: event.chat_id, user_id: event.user_id });
        }
      } else {
        await this.telegram(result.eligible ? 'approveChatJoinRequest' : 'declineChatJoinRequest', { chat_id: event.chat_id, user_id: event.user_id });
      }
      await this.finish(event, result.eligible ? 'approved' : 'declined', result.reason || '', decision);
    } catch (error) {
      if (error.closed) {
        const current = await this.telegram('getChatMember', { chat_id: event.chat_id, user_id: event.user_id });
        if (this.live(event, cfg.source_revision)) {
          await this.finish(event, 'closed', member(current) ? 'membership_confirmed' : 'request_already_closed', decision);
        }
        return;
      }
      if (error instanceof GateError && error.ambiguous === false) this.sql.exec('UPDATE events SET ambiguous=0 WHERE event_key=?', event.event_key);
      throw error;
    }
  }

  async scheduleWelcome(event, cfg) {
    if (!cfg.welcome_template || this.config?.bot_id !== event.bot_id || this.config?.chat_id !== event.chat_id || this.config.mode !== 'auto') return;
    const current = this.getEvent(event.event_key);
    if (!current || !['approved', 'closed'].includes(current.status)) return;
    this.sql.exec("INSERT OR IGNORE INTO welcome_jobs(event_key,bot_id,chat_id,text,state,next_at,deadline_at,updated_at) VALUES(?,?,?,?,'pending',?,?,?)", event.event_key, event.bot_id, event.chat_id, welcomeText(cfg.welcome_template, event), this.now(), this.now() + 600000, this.now());
  }

  async processWelcomes() {
    const jobs = rows(this.sql.exec("SELECT * FROM welcome_jobs WHERE state IN ('pending','delete') AND next_at<=? ORDER BY next_at LIMIT 20", this.now()));
    for (const job of jobs) {
      if (job.deadline_at <= this.now() || job.bot_id !== this.config?.bot_id) {
        this.sql.exec("UPDATE welcome_jobs SET state='manual',reason=?,updated_at=? WHERE event_key=?", job.bot_id !== this.config?.bot_id ? 'bot_changed' : 'retry_deadline', this.now(), job.event_key); continue;
      }
      if (job.state === 'pending' && (this.config.mode !== 'auto' || job.chat_id !== this.config.chat_id)) {
        this.sql.exec("UPDATE welcome_jobs SET state='done',reason='paused',updated_at=? WHERE event_key=?", this.now(), job.event_key); continue;
      }
      const attempt = job.attempts + 1;
      this.sql.exec('UPDATE welcome_jobs SET state=?,attempts=?,updated_at=? WHERE event_key=?', job.state === 'pending' ? 'sending' : 'delete', attempt, this.now(), job.event_key);
      try {
        if (job.state === 'pending') {
          const message = await this.telegram('sendMessage', { chat_id: job.chat_id, text: job.text, disable_notification: true, link_preview_options: { is_disabled: true } });
          if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) throw new GateError('welcome_delivery_unknown', { ambiguous: true });
          this.sql.exec("UPDATE welcome_jobs SET state='delete',message_id=?,next_at=?,deadline_at=?,attempts=0,reason='',updated_at=? WHERE event_key=?", message.message_id, this.now() + 120000, this.now() + 47 * 3600000, this.now(), job.event_key);
        } else {
          await this.telegram('deleteMessage', { chat_id: job.chat_id, message_id: job.message_id });
          this.sql.exec("UPDATE welcome_jobs SET state='done',reason='',updated_at=? WHERE event_key=?", this.now(), job.event_key);
        }
      } catch (error) {
        if (job.state === 'delete' && error.messageMissing) {
          this.sql.exec("UPDATE welcome_jobs SET state='done',reason='',updated_at=? WHERE event_key=?", this.now(), job.event_key); continue;
        }
        const unknown = job.state === 'pending' && error.ambiguous === true;
        const delay = Math.max(Math.min(1800000, 15000 * 2 ** Math.min(7, attempt - 1)), (error.retryAfter || 0) * 1000);
        // sendMessage has no idempotency key. Never resend an uncertain delivery.
        this.sql.exec('UPDATE welcome_jobs SET state=?,reason=?,next_at=?,updated_at=? WHERE event_key=?', unknown ? 'manual' : job.state, unknown ? 'delivery_unknown' : error instanceof GateError ? error.message : 'message_failed', Math.min(this.now() + delay, job.deadline_at), this.now(), job.event_key);
      }
    }
  }

  async status() {
    const counts = Object.fromEntries(rows(this.sql.exec("SELECT status,COUNT(*) AS count FROM events WHERE status NOT IN ('dismissing','dismissed') GROUP BY status")).map(r => [r.status, r.count]));
    const welcomeCounts = Object.fromEntries(rows(this.sql.exec('SELECT state,COUNT(*) AS count FROM welcome_jobs GROUP BY state')).map(r => [r.state, r.count]));
    return { version: VERSION, configured: Boolean(this.config), mode: this.config?.mode || 'off', source_revision: this.config?.source_revision || '', bot_username: this.config?.bot_username || '', bot_id: this.config?.bot_id || '', chat_id: this.config?.chat_id || '', chat_title: this.config?.chat_title || '', join_flow: this.config?.join_flow || 'legacy', miniapp_supported: this.config?.miniapp_supported === true, guard_configured: this.config?.guard_configured === true, miniapp_url: this.config?.worker_url ? this.config.worker_url + '/join' : '', activated_at: this.config?.activated_at || null, next_alarm_at: await this.ctx.storage.getAlarm(), alert: await this.ctx.storage.get('alert') || '', counts, welcome_counts: welcomeCounts };
  }
  history(payload) {
    const allowed = new Set([...ACTIVE, ...TERMINAL, 'manual']);
    const filter = allowed.has(payload.status) ? payload.status : '';
    const offset = Math.max(0, Math.min(100000, Number.isInteger(payload.offset) ? payload.offset : 0));
    const list = rows(this.sql.exec("SELECT e.event_key,e.user_id,e.request_date,e.received_at,e.updated_at,e.status,e.attempts,e.next_at,e.reason,e.decision,COALESCE(w.state,'') AS welcome_state,COALESCE(w.reason,'') AS welcome_reason FROM events e LEFT JOIN welcome_jobs w ON w.event_key=e.event_key WHERE e.status NOT IN ('dismissing','dismissed') " + (filter ? 'AND e.status=? ' : '') + 'ORDER BY e.updated_at DESC,e.event_key DESC LIMIT 30 OFFSET ?', ...(filter ? [filter, offset] : [offset])));
    return { items: list, offset, has_more: list.length === 30 };
  }
  async cleanup() {
    this.sql.exec('DELETE FROM nonces WHERE nonce IN (SELECT nonce FROM nonces WHERE expires_at<? LIMIT 100)', this.now());
    this.sql.exec("DELETE FROM welcome_jobs WHERE event_key IN (SELECT event_key FROM welcome_jobs WHERE state='done' AND updated_at<? LIMIT 100)", this.now() - 30 * DAY);
    this.sql.exec("DELETE FROM events WHERE event_key IN (SELECT event_key FROM events WHERE updated_at<? AND status IN ('approved','declined','observed','closed','superseded','dismissed') AND NOT EXISTS (SELECT 1 FROM welcome_jobs w WHERE w.event_key=events.event_key AND w.state<>'done') LIMIT 100)", this.now() - 30 * DAY);
  }
}
