import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emailbisonInboxes, improvmx } from '../src/services.mjs';
import { parseRpc, pkceChallenge, zapmailDns, zapmailMcp } from '../src/zapmail-mcp.mjs';

const res = (body, { status = 200, type = 'application/json' } = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });

const memStore = (tok) => ({ saved: [], async read() { return tok; }, async write(t) { tok = t; this.saved.push(t); } });
const toolResult = (id, payload) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });

test('PKCE challenge is the base64url SHA-256 of the verifier', async () => {
  const v = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  // The example pair from RFC 7636, appendix B.
  assert.equal(await pkceChallenge(v), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.equal(await pkceChallenge(v), createHash('sha256').update(v).digest('base64url'));
});

test('parseRpc reads a plain JSON answer and an SSE answer', () => {
  const m = { jsonrpc: '2.0', id: 7, result: { ok: true } };
  assert.deepEqual(parseRpc('application/json', JSON.stringify(m), 7), m);
  assert.deepEqual(parseRpc('text/event-stream', `event: message\ndata: ${JSON.stringify(m)}\n\n`, 7), m);
  assert.throws(() => parseRpc('text/event-stream', ': ping\n\n', 7));
});

function mcpServer({ tools, expectBearer }) {
  const seen = [];
  const f = async (url, init) => {
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : JSON.parse(init.body);
    seen.push({ url, body, auth: init.headers.Authorization });
    if (String(url).endsWith('/token')) return res({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 });
    if (init.headers.Authorization !== `Bearer ${expectBearer()}`) return res('no', { status: 401 });
    if (body.method === 'initialize') return res({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {} } });
    if (body.method === 'notifications/initialized') return res('', { status: 202 });
    return res(`data: ${JSON.stringify(toolResult(body.id, tools[body.params.name](body.params.arguments)))}\n\n`, { type: 'text/event-stream' });
  };
  return { f, seen };
}

const tok = (over = {}) => ({ mcp_url: 'https://mcp.test/mcp', client_id: 'c1', token_endpoint: 'https://mcp.test/token', access_token: 'good', refresh_token: 'r1', expires_at: 10_000_000, ...over });

test('the MCP client calls a tool with the bearer token and parses the text result', async () => {
  const srv = mcpServer({ tools: { get_user_dns_records: (a) => ({ status: 200, data: { domainDnsRecords: [{ id: 'r1', zone_id: 'z1', name: 'example.com', type: 'MX', content: 'smtp.google.com', priority: 1, got: a.id }] } }) }, expectBearer: () => 'good' });
  const dns = zapmailDns(zapmailMcp({ store: memStore(tok()), fetch: srv.f, now: () => 0 }));
  const recs = await dns.records('d1');
  assert.deepEqual(recs, [{ id: 'r1', zone_id: 'z1', name: 'example.com', type: 'MX', content: 'smtp.google.com', priority: 1 }]);
  assert.deepEqual(srv.seen.map((s) => s.body.method), ['initialize', 'notifications/initialized', 'tools/call']);
});

test('an expired token is refreshed, saved, and the rotated refresh token kept', async () => {
  const store = memStore(tok({ access_token: 'old', expires_at: 5 }));
  const srv = mcpServer({ tools: { list_domains: () => ({ status: 200, data: { totalPages: 1, domains: [{ id: 'd1', domain: 'Example.com', serviceProvider: 'GOOGLE' }, { id: 'd2', domain: 'mail.example.com', isSubdomain: true }] } }) }, expectBearer: () => 'fresh' });
  const dns = zapmailDns(zapmailMcp({ store, fetch: srv.f, now: () => 1000 }));
  assert.deepEqual(await dns.domains(), [{ id: 'd1', domain: 'example.com', provider: 'GOOGLE' }]);
  assert.equal(srv.seen[0].body.grant_type, 'refresh_token');
  assert.equal(srv.seen[0].body.refresh_token, 'r1');
  assert.equal(store.saved.at(-1).refresh_token, 'r2');
});

test('a 401 on a token that looked valid triggers one refresh and retry', async () => {
  const srv = mcpServer({ tools: { list_domains: () => ({ status: 200, data: { domains: [] } }) }, expectBearer: () => 'fresh' });
  const dns = zapmailDns(zapmailMcp({ store: memStore(tok({ access_token: 'revoked' })), fetch: srv.f, now: () => 0 }));
  assert.deepEqual(await dns.domains(), []);
});

test('the MX update sends host "@" and the record ids, and a tool error is thrown', async () => {
  let sent = null;
  const srv = mcpServer({ tools: { update_user_dns_records: (a) => { sent = a; return { status: 200 }; }, get_user_dns_records: () => ({ status: 403, message: 'role too low' }) }, expectBearer: () => 'good' });
  const dns = zapmailDns(zapmailMcp({ store: memStore(tok()), fetch: srv.f, now: () => 0 }));
  await dns.updateMx('d1', { id: 'r1', zone_id: 'z1' }, { value: 'mx1.improvmx.com', priority: 10 });
  assert.deepEqual(sent, { assignedDomainId: 'd1', zoneId: 'z1', cdfId: 'r1', host: '@', recordType: 'MX', value: 'mx1.improvmx.com', priority: '10' });
  await assert.rejects(() => dns.records('d1'), /role too low/);
  await assert.rejects(() => dns.updateMx('d1', { id: 'r1' }, { value: 'x', priority: 1 }), /zone id/);
});

test('with no saved sign-in the client says to log in', async () => {
  const dns = zapmailDns(zapmailMcp({ store: memStore(null), fetch: async () => res({}) }));
  await assert.rejects(() => dns.domains(), /login/);
});

test('EmailBison: cursor pages are followed and the key is sent as a bearer token', async () => {
  const urls = [];
  const f = async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer k1');
    return url.includes('cursor=abc')
      ? res({ data: [{ email: 'B@example.com', status: 'Not connected' }], meta: { next_cursor: null } })
      : res({ data: [{ email: 'a@example.com', status: 'Connected' }], meta: { next_cursor: 'abc' } });
  };
  const got = await emailbisonInboxes({ baseUrl: 'https://bison.test/', apiKeys: ['k1'], fetch: f });
  assert.deepEqual(got, [{ email: 'a@example.com', connected: true }, { email: 'b@example.com', connected: false }]);
  assert.equal(urls.length, 2);
});

test('EmailBison: an instance without cursors is paged by number, and a failed page throws', async () => {
  const f = async (url) => {
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    return res({ data: [{ email: `p${page}@example.com`, status: 'Connected' }], meta: { current_page: page, last_page: 3 } });
  };
  assert.equal((await emailbisonInboxes({ baseUrl: 'https://bison.test', apiKeys: ['k'], fetch: f })).length, 3);
  await assert.rejects(() => emailbisonInboxes({ baseUrl: 'https://bison.test', apiKeys: ['k'], fetch: async () => res({ message: 'nope' }, { status: 500 }) }), /nope/);
  await assert.rejects(() => emailbisonInboxes({ baseUrl: 'http://bison.test', apiKeys: ['k'] }), /https/);
});

test('ImprovMX: a new domain is added and given a catch-all; an old catch-all is updated by id', async () => {
  const calls = [];
  const fresh = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    if (!init.method && url.endsWith('/domains/example.com')) return res({}, { status: 404 });
    if (!init.method) return res({ aliases: [] });
    return res({ success: true });
  };
  assert.deepEqual(await improvmx('key', { fetch: fresh }).ensure('Example.com', 'replies@example.org'), { added: true });
  assert.deepEqual(calls, ['GET /v4/domains/example.com', 'POST /v4/domains/', 'GET /v4/domains/example.com/aliases/', 'POST /v4/domains/example.com/aliases/']);

  const puts = [];
  const old = async (url, init = {}) => {
    if (init.method === 'PUT') { puts.push([new URL(url).pathname, JSON.parse(init.body)]); return res({}); }
    return res({ aliases: [{ alias: '*', id: 42, forward: 'old@example.org' }] });
  };
  assert.deepEqual(await improvmx('key', { fetch: old }).ensure('example.com', 'replies@example.org'), { added: false });
  assert.deepEqual(puts, [['/v4/domains/example.com/aliases/42', { forward: 'replies@example.org' }]]);
});
