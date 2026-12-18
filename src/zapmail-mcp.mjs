// The Node side of the Zapmail sign-in: a token file outside the repo and a
// one-time browser sign-in that comes back to a loopback address.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { beginLogin, finishLogin } from './zapmail-client.mjs';

export * from './zapmail-client.mjs';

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

/**
 * Sign in once in the browser. Saves the token and returns it.
 * opts: { mcpUrl, store, port, scope, open, fetch, log, timeoutMs }
 */
export async function login(opts) {
  const log = opts.log ?? console.error;
  const port = Number(opts.port) || 8765;
  const start = await beginLogin({ mcpUrl: opts.mcpUrl, redirectUri: `http://127.0.0.1:${port}/callback`, scope: opts.scope, fetch: opts.fetch });
  const code = await waitForCode({ port, state: start.state, timeoutMs: opts.timeoutMs ?? 300_000, onListening: () => {
    log('Open this link to sign in to Zapmail and approve access:\n');
    log(`  ${start.url}\n`);
    if (opts.open !== false) openBrowser(start.url);
  } });
  const saved = await finishLogin(start.pending, code, { fetch: opts.fetch });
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
