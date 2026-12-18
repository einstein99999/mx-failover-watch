// A small client for the Zapmail MCP server (https://mcp.zapmail.ai/mcp).
//
// The server speaks MCP over streamable HTTP and signs people in with OAuth 2
// (authorization code + PKCE, public client, dynamic registration). There is no
// API key. `login()` runs the browser sign-in once and saves a token file
// outside the repo; after that the client refreshes the token by itself.
//
// Only three Zapmail tools are ever called: list_domains, get_user_dns_records
// and update_user_dns_records. Nothing here can buy or delete anything.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const DEFAULT_MCP_URL = 'https://mcp.zapmail.ai/mcp';
export const DEFAULT_SCOPE = 'domains';
const PROTOCOL = '2025-06-18';
const CLIENT_NAME = 'mx-failover-watch';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const pkceChallenge = (verifier) => b64url(createHash('sha256').update(verifier).digest());

// ---------------------------------------------------------------- token file

export function tokenStore(path) {
  return {
    path,
    async read() {
      try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
    },
    async write(tok) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify(tok, null, 2), { mode: 0o600 });
      await chmod(path, 0o600).catch(() => {});
    },
    async clear() { await rm(path, { force: true }); },
  };
}

// ---------------------------------------------------------------- OAuth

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
  for (const k of ['authorization_endpoint', 'token_endpoint']) {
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
 * Sign in once in the browser. Saves the token and returns it.
 * opts: { mcpUrl, store, port, scope, open, fetch, log, timeoutMs }
 */
export async function login(opts) {
  const f = opts.fetch ?? fetch;
  const log = opts.log ?? console.error;
  const mcpUrl = opts.mcpUrl ?? DEFAULT_MCP_URL;
  const port = Number(opts.port) || 8765;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const meta = await discover(mcpUrl, f);
  if (!meta.registration_endpoint) throw new Error('Zapmail sign-in discovery did not return a registration endpoint.');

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

  const verifier = b64url(randomBytes(48));
  const state = b64url(randomBytes(16));
  const auth = new URL(meta.authorization_endpoint);
  const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', state, resource: mcpUrl };
  // Ask for the least: domains and their DNS. Nothing for mailboxes, inbox, billing or credentials.
  const scope = opts.scope ?? DEFAULT_SCOPE;
  if (scope) q.scope = scope;
  for (const [k, v] of Object.entries(q)) auth.searchParams.set(k, v);

  const code = await waitForCode({ port, state, timeoutMs: opts.timeoutMs ?? 300_000, onListening: () => {
    log('Open this link to sign in to Zapmail and approve access:\n');
    log(`  ${auth}\n`);
    if (opts.open !== false) openBrowser(String(auth));
  } });

  const tok = await json(await f(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: reg.client_id, code_verifier: verifier, resource: mcpUrl }),
  }), 'Zapmail token exchange');
  const saved = keep(tok, { mcp_url: mcpUrl, client_id: reg.client_id, token_endpoint: meta.token_endpoint }, Date.now());
  await opts.store.write(saved);
  return saved;
}

function waitForCode({ port, state, timeoutMs, onListening }) {
  return new Promise((resolve, reject) => {
    const page = (msg) => `<!doctype html><meta charset="utf-8"><title>mx-failover-watch</title><body style="font:16px system-ui;margin:3rem">${msg}</body>`;
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const err = url.searchParams.get('error');
      const ok = !err && url.searchParams.get('state') === state && url.searchParams.get('code');
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(ok ? 'Signed in. You can close this tab.' : 'Sign-in did not complete. Go back to the terminal.'));
      clearTimeout(timer);
      server.close();
      if (ok) resolve(url.searchParams.get('code'));
      else reject(new Error(err ? `Zapmail sign-in was refused: ${err}` : 'Zapmail sign-in came back with the wrong state.'));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error('Timed out waiting for the Zapmail sign-in.')); }, timeoutMs);
    server.on('error', (e) => { clearTimeout(timer); reject(new Error(`Could not listen on 127.0.0.1:${port} for the sign-in (${e.code ?? e.message}). Set ZAPMAIL_LOGIN_PORT to a free port.`)); });
    // Loopback only: the sign-in code must never be reachable from the network.
    server.listen(port, '127.0.0.1', onListening);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the link is printed too */ }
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
 * opts: { store, mcpUrl, fetch, now }
 * Returns { call(tool, args) } where call resolves to the tool's parsed JSON.
 */
export function zapmailMcp(opts) {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  let tok = null;
  let session = null;
  let started = false;
  let nextId = 1;

  async function token(force = false) {
    tok ??= await opts.store.read();
    if (!tok?.access_token) throw new Error('Not signed in to Zapmail. Run: node bin/cli.mjs login');
    if (!force && tok.expires_at - now() > 60_000) return tok.access_token;
    if (!tok.refresh_token) throw new Error('The Zapmail sign-in has expired. Run: node bin/cli.mjs login');
    const res = await f(tok.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: tok.client_id, resource: tok.mcp_url }),
    });
    let fresh;
    try { fresh = await json(res, 'Zapmail token refresh'); }
    catch (e) { throw new Error(`${e.message}. Run: node bin/cli.mjs login`); }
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
