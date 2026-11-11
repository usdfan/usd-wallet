export const MINIAPP_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>USD.FAN 入群审核</title><link rel="stylesheet" href="/join/style.css"><script src="https://telegram.org/js/telegram-web-app.js?64"></script><script src="/join/app.js" defer></script></head>
<body><main><div class="brand"><span class="logo">U</span><span>USD.FAN <small>社区入群审核</small></span></div><section class="card" aria-live="polite"><span id="symbol" class="symbol" aria-hidden="true">…</span><h1 id="title">正在核验入群资格</h1><p id="description">正在确认 Telegram 绑定及论坛账号状态，请稍候。</p><p id="identity" class="identity"></p><div class="actions"><button id="bind" hidden>在浏览器中打开论坛</button><button id="check" hidden>绑定完成，重新检查</button><button id="return" hidden>返回群聊</button></div></section><p class="footnote">已绑定用户无需登录论坛。尚未绑定时，请在浏览器中完成绑定，再回到这里检查。</p><p id="error" role="alert"></p></main></body></html>`;

export const MINIAPP_CSS = `:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--tg-theme-text-color,#182635);background:var(--tg-theme-bg-color,#f3f6f9)}*{box-sizing:border-box}body{margin:0;padding:calc(24px + env(safe-area-inset-top)) 20px calc(24px + env(safe-area-inset-bottom));min-height:100vh}main{max-width:460px;margin:0 auto}.brand{display:flex;align-items:center;gap:12px;margin:10px 0 28px;font-weight:750;letter-spacing:.03em}.brand small{display:block;margin-top:3px;font-size:12px;font-weight:400;letter-spacing:0;color:var(--tg-theme-hint-color,#6c7d8f)}.logo{display:grid;place-items:center;width:40px;height:40px;background:#136b54;color:white;border-radius:12px;font-size:23px}.card{border:1px solid color-mix(in srgb,var(--tg-theme-hint-color,#6c7d8f) 18%,transparent);border-radius:22px;padding:30px 24px;background:var(--tg-theme-secondary-bg-color,#fff);box-shadow:0 12px 35px #00000005}.symbol{display:grid;place-items:center;width:52px;height:52px;border-radius:50%;background:#17805e18;color:#17805e;font-size:26px;margin-bottom:24px}h1{font-size:23px;line-height:1.45;margin:0 0 12px}p{font-size:15px;line-height:1.8;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.identity{font-size:12px;color:var(--tg-theme-hint-color,#6c7d8f);margin-top:14px}.actions{display:grid;gap:10px;margin-top:26px}button{width:100%;border:0;border-radius:12px;padding:15px 12px;font:inherit;font-size:15px;font-weight:650;cursor:pointer;color:var(--tg-theme-button-text-color,#fff);background:var(--tg-theme-button-color,#136b54)}button:disabled{opacity:.55;cursor:wait}button:focus-visible{outline:3px solid #57b9d7;outline-offset:3px}#check{background:transparent;color:var(--tg-theme-button-color,#136b54);border:1px solid currentColor}.footnote{margin:22px 4px 0;font-size:12px;color:var(--tg-theme-hint-color,#6c7d8f)}#error{margin-top:14px;font-size:13px;color:var(--tg-theme-destructive-text-color,#bd3d3d)}[hidden]{display:none!important}@media(prefers-color-scheme:dark){:root{color:#edf3f7;background:#15212d}.card{background:var(--tg-theme-secondary-bg-color,#1c2a36)}}`;

export const MINIAPP_JS = String.raw`(() => {
  'use strict';
  const tg = window.Telegram && window.Telegram.WebApp;
  const el = id => document.getElementById(id);
  let bindUrl = '', chatUrl = '', busy = false, lastCheck = 0;
  function text(id, value) { el(id).textContent = value; }
  function render(data) {
    text('title', data.title); text('description', data.description);
    text('symbol', data.state === 'approved' ? '✓' : data.state === 'unbound' ? '↗' : '…');
    text('identity', data.user_label ? '当前申请人：' + data.user_label : '');
    bindUrl = data.bind_url || ''; chatUrl = data.chat_url || '';
    el('bind').hidden = !bindUrl;
    el('check').hidden = !['unbound', 'pending', 'unavailable'].includes(data.state);
    el('check').textContent = data.state === 'unbound' ? '绑定完成，重新检查' : '重新检查';
    el('return').hidden = !['approved', 'declined', 'expired', 'manual', 'paused'].includes(data.state);
    el('return').textContent = data.state === 'approved' ? '进入群聊' : '返回群聊';
  }
  async function check() {
    if (busy) return;
    if (!tg || !tg.initData) {
      render({ state: 'expired', title: '请从 Telegram 入群申请打开', description: '这个页面用于核验你的入群申请。请返回 Telegram 群，通过申请入群打开审核页。' }); return;
    }
    if (Date.now() - lastCheck < 5000) { text('error', '请稍候几秒再检查。'); return; }
    busy = true; lastCheck = Date.now(); text('error', '');
    document.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      const response = await fetch('/join/check', { method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ init_data: tg.initData }), signal: AbortSignal.timeout(45000) });
      const data = await response.json();
      if (!data.state) throw new Error('暂时无法连接审核服务，请稍后重新检查。');
      render(data);
    } catch { render({ state: 'unavailable', title: '暂时无法连接审核服务', description: '你的申请不会因此被自动拒绝。请稍后重新检查。' }); }
    finally { busy = false; document.querySelectorAll('button').forEach(button => { button.disabled = false; }); }
  }
  el('bind').addEventListener('click', () => {
    try { const url = new URL(bindUrl); if (url.protocol !== 'https:') return; tg.openLink(url.href, { try_instant_view: false }); }
    catch { text('error', '未能打开浏览器，请稍后重试。'); }
  });
  el('check').addEventListener('click', check);
  el('return').addEventListener('click', () => {
    if (!tg) return;
    if (/^https:\/\/t\.me\/[a-zA-Z0-9_]+$/.test(chatUrl)) tg.openTelegramLink(chatUrl);
    tg.close();
  });
  if (tg) { tg.ready(); tg.expand(); }
  check();
})();`;

export function miniAppAsset(path) {
  const asset = path === '/join' || path === '/join/' ? [MINIAPP_HTML, 'text/html']
    : path === '/join/app.js' ? [MINIAPP_JS, 'text/javascript']
      : path === '/join/style.css' ? [MINIAPP_CSS, 'text/css'] : null;
  if (!asset) return null;
  return new Response(asset[0], { headers: {
    'content-type': asset[1] + '; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'",
  } });
}
