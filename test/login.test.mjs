import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { login, pkceChallenge } from '../src/zapmail-mcp.mjs';

// A stand-in sign-in server on loopback: discovery, registration, consent, token.
function fakeAuthServer() {
  const seen = { register: null, authorize: null, token: null };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const c of req) raw += c;
    const origin = `http://127.0.0.1:${server.address().port}`;
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return send(200, { authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` });
    }
    if (url.pathname === '/register') { seen.register = JSON.parse(raw); return send(201, { client_id: 'client-123' }); }
    if (url.pathname === '/authorize') {
      seen.authorize = Object.fromEntries(url.searchParams);
      const back = new URL(seen.authorize.redirect_uri);
      back.searchParams.set('code', 'code-abc');
      back.searchParams.set('state', seen.authorize.state);
      return send(302, {}, { Location: String(back) });
    }
    if (url.pathname === '/token') {
      seen.token = Object.fromEntries(new URLSearchParams(raw));
      return send(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
    }
    send(404, {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, origin: `http://127.0.0.1:${server.address().port}` })));
}

test('login registers a public client, proves PKCE, and saves the token', async () => {
  const auth = await fakeAuthServer();
  const saved = [];
  const store = { write: async (t) => { saved.push(t); } };
  // Stand in for the person: follow the printed link, which redirects to the loopback callback.
  const log = (line) => { const m = String(line).match(/https?:\/\/\S+/); if (m) fetch(m[0]).then((r) => r.text()); };
  try {
    const tok = await login({ mcpUrl: `${auth.origin}/mcp`, store, port: 18765, open: false, log, timeoutMs: 5000 });
    assert.equal(tok.access_token, 'at-1');
    assert.equal(tok.refresh_token, 'rt-1');
    assert.equal(tok.client_id, 'client-123');
    assert.equal(saved.length, 1);
    assert.equal(auth.seen.register.token_endpoint_auth_method, 'none');
    assert.deepEqual(auth.seen.register.redirect_uris, ['http://127.0.0.1:18765/callback']);
    assert.equal(auth.seen.authorize.code_challenge_method, 'S256');
    assert.equal(auth.seen.authorize.scope, 'domains', 'asks only for domain access');
    assert.equal(auth.seen.authorize.code_challenge, await pkceChallenge(auth.seen.token.code_verifier));
    assert.equal(auth.seen.token.code, 'code-abc');
    assert.equal(auth.seen.token.client_id, 'client-123');
  } finally {
    auth.server.close();
  }
});

test('login refuses a callback with the wrong state', async () => {
  const auth = await fakeAuthServer();
  const log = (line) => { if (/https?:\/\//.test(String(line))) fetch('http://127.0.0.1:18766/callback?code=x&state=wrong').then((r) => r.text()); };
  try {
    await assert.rejects(() => login({ mcpUrl: `${auth.origin}/mcp`, store: { write: async () => {} }, port: 18766, open: false, log, timeoutMs: 5000 }), /wrong state/);
  } finally {
    auth.server.close();
  }
});
