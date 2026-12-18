import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, scheduledRun } from '../worker/index.mjs';
import { pkceChallenge } from '../src/zapmail-client.mjs';

const ADMIN = 'an-admin-key-of-enough-length';
const res = (body, status = 200, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });

function fakeKv() {
  const m = new Map();
  return {
    m,
    async get(k, type) { const v = m.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
  };
}

// Zapmail, EmailBison and Slack in one stand-in fetch.
function fakeNet({ inboxes, mx = 'smtp.google.com' }) {
  const net = { seen: [], slack: [], mx, inboxes, bisonFails: false };
  net.fetch = async (url, init = {}) => {
    const u = new URL(url);
    net.seen.push(`${init.method ?? 'GET'} ${u.host}${u.pathname}`);
    if (u.host === 'mcp.test') {
      if (u.pathname.startsWith('/.well-known')) return res({ authorization_endpoint: 'https://mcp.test/authorize', token_endpoint: 'https://mcp.test/token', registration_endpoint: 'https://mcp.test/register' });
      if (u.pathname === '/register') { net.registered = JSON.parse(init.body); return res({ client_id: 'c1' }, 201); }
      if (u.pathname === '/token') { net.tokenBody = Object.fromEntries(init.body); return res({ access_token: 'tok-acc-1', refresh_token: 'tok-ref-1', expires_in: 3600 }); }
      const body = JSON.parse(init.body);
      if (init.headers.Authorization !== 'Bearer tok-acc-1') return res('no', 401);
      if (body.method === 'initialize') return res({ jsonrpc: '2.0', id: body.id, result: {} });
      if (body.method !== 'tools/call') return res('', 202);
      const a = body.params.arguments;
      let out;
      if (body.params.name === 'list_domains') out = { status: 200, data: { totalPages: 1, domains: [{ id: 'd1', domain: 'example.com' }] } };
      else if (body.params.name === 'get_user_dns_records') out = { status: 200, data: { domainDnsRecords: [{ id: 'r1', zone_id: 'z', name: 'example.com', type: 'MX', content: net.mx, priority: 1 }] } };
      else { net.mx = a.value; out = { status: 200 }; }
      return res({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
    }
    if (u.host === 'bison.test') {
      if (net.bisonFails) return res({ message: 'down' }, 500);
      return res({ data: net.inboxes.map(([email, ok]) => ({ email, status: ok ? 'Connected' : 'Not connected' })), meta: { next_cursor: null } });
    }
    if (u.host === 'hooks.test') { net.slack.push(JSON.parse(init.body).text); return res('ok', 200, 'text/plain'); }
    throw new Error(`unexpected request to ${u.host}`);
  };
  return net;
}

const envOf = (kv, over = {}) => ({ STATE: kv, ADMIN_KEY: ADMIN, MODE: 'watch', EMAILBISON_URL: 'https://bison.test', EMAILBISON_API_KEY: 'k', ZAPMAIL_MCP_URL: 'https://mcp.test/mcp', SLACK_WEBHOOK_URL: 'https://hooks.test/x', ...over });
const post = (path, key) => new Request(`https://w.example.workers.dev${path}`, { method: 'POST', body: new URLSearchParams({ key }) });

test('the page shows no data, and every action needs the admin key', async () => {
  const kv = fakeKv();
  const net = fakeNet({ inboxes: [] });
  const page = await handle(new Request('https://w.example.workers.dev/'), envOf(kv), net.fetch);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /example\.com|bison/);
  for (const path of ['/login', '/check', '/run', '/logout']) {
    assert.equal((await handle(post(path, 'wrong'), envOf(kv), net.fetch)).status, 403, path);
  }
  assert.equal((await handle(post('/login', ''), envOf(kv, { ADMIN_KEY: 'short' }), net.fetch)).status, 503);
  assert.equal((await handle(new Request('https://w.example.workers.dev/run'), envOf(kv), net.fetch)).status, 404);
  assert.deepEqual(net.seen, [], 'nothing went out without the key');
});

test('sign-in: redirects to Zapmail with PKCE and the Worker callback, then stores the token once', async () => {
  const kv = fakeKv();
  const net = fakeNet({ inboxes: [] });
  const r = await handle(post('/login', ADMIN), envOf(kv), net.fetch);
  assert.equal(r.status, 303);
  const to = new URL(r.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://mcp.test/authorize');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://w.example.workers.dev/callback');
  assert.equal(to.searchParams.get('scope'), 'domains');
  assert.deepEqual(net.registered.redirect_uris, ['https://w.example.workers.dev/callback']);
  const state = to.searchParams.get('state');

  const bad = await handle(new Request('https://w.example.workers.dev/callback?code=abc&state=not-the-right-state'), envOf(kv), net.fetch);
  assert.equal(bad.status, 400);
  assert.equal(kv.m.has('zapmail-token'), false);

  const ok = await handle(new Request(`https://w.example.workers.dev/callback?code=abc&state=${state}`), envOf(kv), net.fetch);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(kv.m.get('zapmail-token')).access_token, 'tok-acc-1');
  assert.equal(to.searchParams.get('code_challenge'), await pkceChallenge(net.tokenBody.code_verifier));
  assert.doesNotMatch(await ok.text(), /tok-acc-1|tok-ref-1/, 'the token is never shown');

  const replay = await handle(new Request(`https://w.example.workers.dev/callback?code=abc&state=${state}`), envOf(kv), net.fetch);
  assert.equal(replay.status, 400, 'a sign-in link works once');
});

const signedIn = () => { const kv = fakeKv(); kv.m.set('zapmail-token', JSON.stringify({ mcp_url: 'https://mcp.test/mcp', client_id: 'c1', token_endpoint: 'https://mcp.test/token', access_token: 'tok-acc-1', refresh_token: 'tok-ref-1', expires_at: Date.now() + 3_000_000 })); return kv; };

test('the hourly run alerts on a fully down domain and saves state in KV; watch mode never writes DNS', async () => {
  const kv = signedIn();
  const net = fakeNet({ inboxes: [['a@example.com', false], ['b@example.com', false]] });
  const r = await scheduledRun(envOf(kv), net.fetch);
  assert.deepEqual(r.fully_down, ['example.com']);
  assert.equal(net.slack.length, 1);
  assert.ok(JSON.parse(kv.m.get('state')).domains['example.com'].all_down_since);
  await scheduledRun(envOf(kv), net.fetch);
  assert.equal(net.slack.length, 1, 'no repeat alert');
  assert.equal(net.mx, 'smtp.google.com');
});

test('check from the page changes nothing and sends no alert', async () => {
  const kv = signedIn();
  const net = fakeNet({ inboxes: [['a@example.com', false]] });
  const r = await handle(post('/check', ADMIN), envOf(kv), net.fetch);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /example\.com/);
  assert.equal(kv.m.has('state'), false);
  assert.deepEqual(net.slack, []);
});

test('a failed run changes nothing and tells Slack once a day, not every hour', async () => {
  const kv = signedIn();
  const net = fakeNet({ inboxes: [] });
  net.bisonFails = true;
  let now = 1_000_000_000_000;
  assert.equal(await scheduledRun(envOf(kv), net.fetch, () => now), null);
  now += 3_600_000;
  await scheduledRun(envOf(kv), net.fetch, () => now);
  assert.equal(net.slack.length, 1);
  assert.match(net.slack[0], /could not run/);
  assert.equal(kv.m.has('state'), false);
  now += 24 * 3_600_000;
  await scheduledRun(envOf(kv), net.fetch, () => now);
  assert.equal(net.slack.length, 2);
});

test('not signed in: the run fails safely and points at the sign-in button', async () => {
  const kv = fakeKv();
  const net = fakeNet({ inboxes: [] });
  await scheduledRun(envOf(kv), net.fetch);
  assert.match(net.slack[0], /Sign in to Zapmail/);
});
