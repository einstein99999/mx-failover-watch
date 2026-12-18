// The Node side: where files live, the .env loader and the state file.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { baseSettings } from './core.mjs';

export { manualChange, missing, runOnce } from './core.mjs';

// ---------------------------------------------------------------- settings

export const homeDir = (env = process.env) => env.MXW_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'mx-failover-watch');

/** Read KEY=VALUE lines. Lines starting with # and blank lines are skipped. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, eq).trim()] = v;
  }
  return out;
}

/** Real environment wins, then ./.env, then the .env in the home folder. */
export async function loadEnv(env = process.env, cwd = process.cwd()) {
  const merged = {};
  for (const p of [join(homeDir(env), '.env'), join(cwd, '.env')]) {
    try { Object.assign(merged, parseEnvFile(await readFile(p, 'utf8'))); } catch { /* no file */ }
  }
  return { ...merged, ...env };
}

/** The shared settings plus where this computer keeps the token and state. */
export function settings(env) {
  const home = homeDir(env);
  return { ...baseSettings(env), tokenPath: join(home, 'zapmail.json'), statePath: env.STATE_FILE || join(home, 'state.json') };
}

// ---------------------------------------------------------------- state file

export function stateFile(path) {
  return {
    async read() {
      try { return JSON.parse(await readFile(path, 'utf8')); }
      catch (e) {
        if (e.code === 'ENOENT') return { domains: {} };
        // A state file that cannot be read may hold a saved MX. Stop instead of starting over.
        throw new Error(`The state file ${path} could not be read (${e.message}). Fix or move it, then run again.`);
      }
    },
    async write(state) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(tmp, path);
    },
  };
}
