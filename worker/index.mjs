// mx-failover-watch as a Cloudflare Worker: no server to keep running.
//
// A cron trigger runs the same watch every hour. State and the Zapmail token
// live in a KV namespace bound as STATE. A small page lets the owner sign in to
// Zapmail and run a check; every action on it needs the ADMIN_KEY secret.

import { baseSettings, missing, runOnce } from '../src/core.mjs';
import { emailbisonInboxes, improvmx, slackPost } from '../src/services.mjs';
import { beginLogin, finishLogin, zapmailDns, zapmailMcp } from '../src/zapmail-client.mjs';

const TOKEN_KEY = 'zapmail-token';
const STATE_KEY = 'state';
const pendingKey = (state) => `pending:${state}`;
const LOGIN_HINT = 'Open the Worker page and press "Sign in to Zapmail".';

const kvJson = (kv, key, empty) => ({
  async read() { return (await kv.get(key, 'json')) ?? empty(); },
  async write(v) { await kv.put(key, JSON.stringify(v)); },
});

function build(env, s, f) {
  const dns = zapmailDns(zapmailMcp({ store: kvJson(env.STATE, TOKEN_KEY, () => null), mcpUrl: s.mcpUrl, fetch: f, loginHint: LOGIN_HINT }));
  return {
    settings: s,
    dns,
    inboxes: () => emailbisonInboxes({ baseUrl: s.emailbisonUrl, apiKeys: s.emailbisonKeys, fetch: f }),
    forwarder: s.improvmxKey ? improvmx(s.improvmxKey, { fetch: f }) : { ensure: async () => { throw new Error('IMPROVMX_API_KEY is not set.'); } },
    alert: s.slackWebhook ? (text) => slackPost(s.slackWebhook, text, f) : null,
    store: kvJson(env.STATE, STATE_KEY, () => ({ domains: {} })),
  };
}

function ready(env, mode) {
  if (!env.STATE) throw new Error('The KV namespace is not bound as STATE. See wrangler.toml.example.');
  const s = baseSettings(env);
  if (mode) s.mode = mode;
  const gaps = missing(s);
  if (gaps.length) throw new Error(`Not ready: ${gaps.join(' ')}`);
  return s;
}

/** The hourly run. A failure changes nothing; Slack hears about it at most once a day. */
export async function scheduledRun(env, f = fetch, now = Date.now) {
  try {
    const s = ready(env);
    const r = await runOnce(build(env, s, f));
    console.log(JSON.stringify({ at: r.at, mode: r.mode, checked: r.domains_checked, fully_down: r.fully_down, flipped: r.flipped, changes: r.changes.length, alert_error: r.alert_error }));
    return r;
  } catch (e) {
    console.error(`run failed, nothing changed: ${e.message}`);
    const hook = String(env.SLACK_WEBHOOK_URL ?? '').trim();
    if (hook && env.STATE) {
      const last = Number(await env.STATE.get('last-failure-alert')) || 0;
      if (now() - last > 24 * 3_600_000) {
        await env.STATE.put('last-failure-alert', String(now()));
        await slackPost(hook, `:warning: *Sending domain watch* could not run, so no domain is being watched: ${e.message}`, f).catch(() => {});
      }
    }
    return null;
  }
}

// ---------------------------------------------------------------- the page

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const html = (body, status = 200) => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>mx-failover-watch</title><body style="font:16px/1.5 system-ui;max-width:44rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' } },
);

const home = () => html(`<h1>mx-failover-watch</h1>
<p>This Worker checks your sending domains every hour. Enter your admin key to use the buttons.</p>
<form method="post">
  <p><label>Admin key<br><input type="password" name="key" required autocomplete="off" style="width:100%;padding:.5rem"></label></p>
  <p>
    <button formaction="/login">Sign in to Zapmail</button>
    <button formaction="/check">Check now (changes nothing)</button>
    <button formaction="/run">Run now</button>
    <button formaction="/logout">Forget the Zapmail sign-in</button>
  </p>
</form>`);

async function sameKey(given, real) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, real].map((v) => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function handle(request, env, f = fetch) {
  const url = new URL(request.url);
  try {
    if (request.method === 'GET' && url.pathname === '/') return home();

    if (request.method === 'GET' && url.pathname === '/callback') {
      const state = url.searchParams.get('state') ?? '';
      const code = url.searchParams.get('code') ?? '';
      const pending = /^[\w-]{10,}$/.test(state) ? await env.STATE.get(pendingKey(state), 'json') : null;
      if (!pending || !code) return html('<h1>Sign-in did not complete</h1><p>Go back and press "Sign in to Zapmail" again.</p>', 400);
      // One use only: a replayed link finds nothing.
      await env.STATE.delete(pendingKey(state));
      await env.STATE.put(TOKEN_KEY, JSON.stringify(await finishLogin(pending, code, { fetch: f })));
      return html('<h1>Signed in to Zapmail</h1><p>The hourly check can read your domains now. <a href="/">Back</a></p>');
    }

    if (request.method !== 'POST' || !['/login', '/check', '/run', '/logout'].includes(url.pathname)) return html('<h1>Not found</h1>', 404);

    const admin = String(env.ADMIN_KEY ?? '');
    if (admin.length < 16) return html('<h1>Not set up</h1><p>Set the ADMIN_KEY secret to at least 16 characters, then try again.</p>', 503);
    if (!env.STATE) return html('<h1>Not set up</h1><p>The KV namespace is not bound as STATE.</p>', 503);
    const key = (await request.formData()).get('key') ?? '';
    if (!(await sameKey(key, admin))) return html('<h1>Wrong admin key</h1><p><a href="/">Back</a></p>', 403);

    if (url.pathname === '/login') {
      const s = baseSettings(env);
      const start = await beginLogin({ mcpUrl: s.mcpUrl, redirectUri: `${url.origin}/callback`, scope: s.zapmailScope, fetch: f });
      await env.STATE.put(pendingKey(start.state), JSON.stringify(start.pending), { expirationTtl: 600 });
      return new Response(null, { status: 303, headers: { Location: start.url, 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/logout') {
      await env.STATE.delete(TOKEN_KEY);
      return html('<h1>Done</h1><p>The Zapmail sign-in was removed from this Worker. <a href="/">Back</a></p>');
    }
    const check = url.pathname === '/check';
    const s = ready(env, check ? 'watch' : undefined);
    const r = await runOnce(build(env, s, f), check ? { save: false, alert: false } : {});
    return html(`<h1>${check ? 'Check' : 'Run'} finished</h1><p><a href="/">Back</a></p><pre style="white-space:pre-wrap">${esc(JSON.stringify(r, null, 2))}</pre>`);
  } catch (e) {
    return html(`<h1>That did not work</h1><p>${esc(e.message)}</p><p><a href="/">Back</a></p>`, 500);
  }
}

export default {
  fetch: (request, env) => handle(request, env),
  scheduled: (event, env, ctx) => ctx.waitUntil(scheduledRun(env)),
};
