// OLMALIQ SHET · front proxy (Cloudflare Worker, free plan is enough).
// Telegram, the subscriber app and the dispatcher panel talk only to this address; the real server address is
// kept in the Worker's secret settings and is never shown to anyone. Junk is dropped here, before it costs
// anything on the server.
//
// Settings: Cloudflare → Workers → this worker → Settings → Variables and Secrets
//   ORIGIN_URL  (secret)  — the server /exec address           ← from proxySetup() in the editor log
//   TG_SECRET   (secret)  — the Telegram header secret         ← from proxySetup()
//   PAGES_URL   (text)    — where app.html and index.html are, e.g. https://name.github.io/repo
//                           (then the pages open from this domain: /app and /panel)

const LIMITS = { app: 60, dispatch: 240 };          // requests per minute from one address
const MAX_BODY = 64000;
const hits = new Map();                              // best effort, per Worker instance

function rate(req, kind) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x', minute = Math.floor(Date.now() / 60000), key = kind + ':' + ip + ':' + minute;
  const n = (hits.get(key) || 0) + 1; hits.set(key, n);
  if (hits.size > 5000) for (const k of hits.keys()) if (!k.endsWith(':' + minute)) hits.delete(k);
  return n <= LIMITS[kind];
}
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cache-Control': 'no-store'
};
function reply(body, status, type, extra) {
  return new Response(body, { status, headers: { 'Content-Type': type || 'text/plain;charset=UTF-8', ...SECURITY, ...(extra || {}) } });
}
const json = (o, extra) => reply(JSON.stringify(o), 200, 'application/json;charset=UTF-8', extra);
function cors(req, env, url) {
  const origin = req.headers.get('Origin') || '';
  let pages = ''; try { pages = env.PAGES_URL ? new URL(env.PAGES_URL).origin : ''; } catch (e) {}
  return origin && (origin === url.origin || origin === pages) ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
}
async function forward(env, query, body, type) {
  if (!/^https:\/\/[^\s]+\/exec$/.test(env.ORIGIN_URL || '')) return { status: 503, text: '{"ok":false,"error":"BUSY"}' };
  const r = await fetch(env.ORIGIN_URL + query, { method: 'POST', body, headers: { 'Content-Type': type }, redirect: 'follow' });
  return { status: r.status, text: await r.text() };
}
async function page(env, file) {
  const base = String(env.PAGES_URL || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(base)) return reply('Not found', 404);
  const r = await fetch(base + '/' + file, { cf: { cacheTtl: 300 } });
  if (!r.ok) return reply('Not found', 404);
  // Only our own headers go out: nothing tells where the page is stored.
  return reply(await r.text(), 200, 'text/html;charset=UTF-8', {
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/exec') {
      if (req.method === 'OPTIONS') return reply('', 204, '', { ...cors(req, env, url), 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' });
      if (req.method !== 'POST') return reply('Not found', 404);
      if (Number(req.headers.get('Content-Length') || 0) > MAX_BODY) return reply('Too large', 413);
      const body = await req.text(); if (body.length > MAX_BODY) return reply('Too large', 413);
      const hook = url.searchParams.get('hook'), api = url.searchParams.get('api');
      if (hook) {
        // Telegram sends the secret header; the one-time setup check (a probe) is verified by the server itself.
        const fromTelegram = !!env.TG_SECRET && req.headers.get('X-Telegram-Bot-Api-Secret-Token') === env.TG_SECRET;
        if (!fromTelegram && !/"probe"\s*:\s*"olmaliq-v200"/.test(body)) return reply('OK', 200);
        if (!/^[A-Za-z0-9_-]{48,128}$/.test(hook)) return reply('OK', 200);
        const r = await forward(env, '?hook=' + encodeURIComponent(hook), body, 'application/json');
        // A server error is passed on, so Telegram delivers the update again later instead of losing it.
        return reply(r.status < 400 ? r.text : 'Retry', r.status < 400 ? 200 : 502);
      }
      if (api === 'app' || api === 'dispatch') {
        const headers = cors(req, env, url);
        if (!rate(req, api)) return json({ ok: false, error: 'RATE' }, headers);
        if (body.length > 20000) return json({ ok: false, error: 'BAD' }, headers);
        const r = await forward(env, '?api=' + api, body, 'text/plain;charset=UTF-8');
        if (r.status >= 400 || !/^\s*\{/.test(r.text)) return json({ ok: false, error: 'BUSY' }, headers);
        return reply(r.text, 200, 'application/json;charset=UTF-8', headers);
      }
      return reply('Not found', 404);
    }
    if (req.method === 'GET' && (url.pathname === '/app' || url.pathname === '/app.html')) return page(env, 'app.html');
    if (req.method === 'GET' && (url.pathname === '/panel' || url.pathname === '/panel/')) return page(env, 'index.html');
    if (req.method === 'GET' && (url.pathname === '/terms' || url.pathname === '/terms.html')) return page(env, 'terms.html');
    if (req.method === 'GET' && (url.pathname === '/home' || url.pathname === '/home.html')) return page(env, 'home.html');
    return reply('Not found', 404);
  }
};
