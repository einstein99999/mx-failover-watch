// The Zapmail MCP client (https://mcp.zapmail.ai/mcp), with no Node-only
// imports, so the same code runs under Node and in a Cloudflare Worker.
//
// The server speaks MCP over streamable HTTP and signs people in with OAuth 2
// (authorization code + PKCE, public client, dynamic registration). There is no
// API key. Only three Zapmail tools are ever called: list_domains,
// get_user_dns_records and update_user_dns_records. Nothing here can buy or
// delete anything.

export const DEFAULT_MCP_URL = 'https://mcp.zapmail.ai/mcp';
/** Ask for the least: domains and their DNS. Nothing for mailboxes, inbox, billing or credentials. */
export const DEFAULT_SCOPE = 'domains';
const PROTOCOL = '2025-06-18';
export const CLIENT_NAME = 'mx-failover-watch';

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export const pkceChallenge = async (verifier) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));

// ---------------------------------------------------------------- OAuth steps

async function json(res, what) {
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`${what} failed (${res.status}): ${String(body.error_description ?? body.error ?? text).slice(0, 200)}`);
  return body;
}

export async function discover(mcpUrl, f = fetch) {
  const origin = new URL(mcpUrl).origin;
  const meta = await json(await f(`${origin}/.well-known/oauth-authorization-server`), 'Zapmail sign-in discovery');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
    if (!meta[k]) throw new Error(`Zapmail sign-in discovery did not return ${k}.`);
  }
  return meta;
}

const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== ''));

function keep(tok, prev, nowMs) {
  if (!tok.access_token) throw new Error('Zapmail did not return an access token.');
  return {
    ...prev,
    access_token: tok.access_token,
    // A server may or may not rotate the refresh token; keep the old one if it sends none.
    refresh_token: tok.refresh_token ?? prev.refresh_token ?? null,
    expires_at: nowMs + (Number(tok.expires_in) || 3600) * 1000,
  };
}

/**
 * First half of a sign-in: register this tool as a public client and build the
 * consent link. Keep `pending` until the browser comes back with a code.
 */
export async function beginLogin({ mcpUrl = DEFAULT_MCP_URL, redirectUri, scope = DEFAULT_SCOPE, fetch: f = fetch }) {
  const meta = await discover(mcpUrl, f);
  const reg = await json(await f(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  }), 'Zapmail client registration');
  if (!reg.client_id) throw new Error('Zapmail client registration returned no client id.');
  const verifier = randomToken(48);
  const state = randomToken(16);
  const url = new URL(meta.authorization_endpoint);
  const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: await pkceChallenge(verifier), code_challenge_method: 'S256', state, resource: mcpUrl };
  if (scope) q.scope = scope;
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
  return { url: String(url), state, pending: { mcp_url: mcpUrl, client_id: reg.client_id, token_endpoint: meta.token_endpoint, redirect_uri: redirectUri, verifier } };
}

/** Second half: trade the code for tokens. Returns the token record to save. */
export async function finishLogin(pending, code, { fetch: f = fetch, now = Date.now } = {}) {
  const tok = await json(await f(pending.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code, redirect_uri: pending.redirect_uri, client_id: pending.client_id, code_verifier: pending.verifier, resource: pending.mcp_url }),
  }), 'Zapmail token exchange');
  return keep(tok, { mcp_url: pending.mcp_url, client_id: pending.client_id, token_endpoint: pending.token_endpoint }, now());
}

// ---------------------------------------------------------------- MCP calls

/** Read a JSON-RPC answer that came back as plain JSON or as one SSE stream. */
export function parseRpc(contentType, text, id) {
  const pick = (m) => (m && (m.id === id || m.id == null) && (m.result !== undefined || m.error !== undefined) ? m : null);
  if (String(contentType ?? '').includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try { const m = pick(JSON.parse(data)); if (m) return m; } catch { /* keep looking */ }
    }
    throw new Error('The Zapmail MCP answer held no result.');
  }
  try { const m = pick(JSON.parse(text)); if (m) return m; } catch { /* fall through */ }
  throw new Error(`The Zapmail MCP answer was not readable: ${text.slice(0, 160)}`);
}

/**
 * opts: { store, mcpUrl, fetch, now, loginHint }
 * Returns { call(tool, args) } where call resolves to the tool's parsed JSON.
 */
export function zapmailMcp(opts) {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  let tok = null;
  let session = null;
  let started = false;
  let nextId = 1;
  const hint = opts.loginHint ?? 'Run: node bin/cli.mjs login';

  async function token(force = false) {
    tok ??= await opts.store.read();
    if (!tok?.access_token) throw new Error(`Not signed in to Zapmail. ${hint}`);
    if (!force && tok.expires_at - now() > 60_000) return tok.access_token;
    if (!tok.refresh_token) throw new Error(`The Zapmail sign-in has expired. ${hint}`);
    const res = await f(tok.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: tok.client_id, resource: tok.mcp_url }),
    });
    let fresh;
    try { fresh = await json(res, 'Zapmail token refresh'); }
    catch (e) { throw new Error(`${e.message}. ${hint}`); }
    tok = keep(fresh, tok, now());
    // Save at once: if the refresh token rotated, the old one is already dead.
    await opts.store.write(tok);
    return tok.access_token;
  }

  async function post(body, bearer) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearer}`, 'MCP-Protocol-Version': PROTOCOL };
    if (session) headers['Mcp-Session-Id'] = session;
    return f(opts.mcpUrl ?? tok.mcp_url ?? DEFAULT_MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  async function rpc(method, params) {
    const id = nextId++;
    const body = { jsonrpc: '2.0', id, method, params };
    let res = await post(body, await token());
    if (res.status === 401) res = await post(body, await token(true));
    const text = await res.text();
    if (!res.ok) throw new Error(`Zapmail MCP ${method} failed (${res.status}): ${text.slice(0, 200)}`);
    session = res.headers.get('mcp-session-id') ?? session;
    const msg = parseRpc(res.headers.get('content-type'), text, id);
    if (msg.error) throw new Error(`Zapmail MCP ${method} failed: ${String(msg.error.message ?? '').slice(0, 200)}`);
    return msg.result;
  }

  async function start() {
    if (started) return;
    await rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: CLIENT_NAME, version: '0.1.0' } });
    started = true;
    // A notification has no id and expects no answer; a stateless server may ignore it.
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, await token()).then((r) => r.text()).catch(() => {});
  }

  return {
    async call(tool, args = {}) {
      await start();
      const result = await rpc('tools/call', { name: tool, arguments: args });
      const text = (result?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('');
      if (result?.isError) throw new Error(`Zapmail ${tool} failed: ${text.slice(0, 200)}`);
      let out = result?.structuredContent ?? null;
      if (!out) { try { out = JSON.parse(text); } catch { throw new Error(`Zapmail ${tool} returned something unreadable: ${text.slice(0, 160)}`); } }
      if (Number(out?.status) >= 400) throw new Error(`Zapmail ${tool} failed (${out.status}): ${String(out.message ?? '').slice(0, 200)}`);
      return out;
    },
  };
}

// ---------------------------------------------------------------- what the tool needs from Zapmail

/** The DNS host the rules talk to, backed by the MCP client above. */
export function zapmailDns(mcp) {
  return {
    /** Every domain in the active Zapmail workspace: [{ id, domain, provider }] */
    async domains() {
      const out = [];
      for (let page = 1; page <= 50; page++) {
        const r = await mcp.call('list_domains', { limit: 100, page });
        const rows = r?.data?.domains ?? [];
        for (const d of rows) {
          if (d?.id && d?.domain && !d.isSubdomain) out.push({ id: String(d.id), domain: String(d.domain).toLowerCase(), provider: d.serviceProvider ?? null });
        }
        if (rows.length < 100 || page >= Number(r?.data?.totalPages ?? 1)) break;
      }
      return out;
    },
    async records(domainId) {
      const r = await mcp.call('get_user_dns_records', { id: domainId });
      return (r?.data?.domainDnsRecords ?? []).map((x) => ({ id: String(x.id), zone_id: x.zone_id ?? null, name: String(x.name ?? ''), type: String(x.type ?? ''), content: String(x.content ?? ''), priority: x.priority ?? null }));
    },
    /** Rewrite one existing root MX record in place. */
    async updateMx(domainId, record, to) {
      if (!record.zone_id) throw new Error('The Zapmail MX update needs the record\'s zone id, and the DNS read did not return one.');
      // The host must be "@" for a root record, or Zapmail creates a new one under a wrong name.
      await mcp.call('update_user_dns_records', { assignedDomainId: domainId, zoneId: record.zone_id, cdfId: record.id, host: '@', recordType: 'MX', value: to.value, priority: String(to.priority) });
    },
  };
}
