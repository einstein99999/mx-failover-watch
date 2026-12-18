// Settings, the state file, and one run of the watch.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_WAIT_HOURS, MAX_FLIPS_PER_RUN, MIN_WAIT_HOURS,
  alertText, cleanHost, cleanMode, domainHealth, flipDomain, isEmail, planFailover, restoreDomain,
} from './rules.mjs';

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

const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function settings(env) {
  const home = homeDir(env);
  const mode = cleanMode(env.MODE || 'watch');
  if (!mode) throw new Error('MODE must be watch, dry_run or live.');
  const s = {
    mode,
    waitHours: Math.max(MIN_WAIT_HOURS, Number(env.WAIT_HOURS) || DEFAULT_WAIT_HOURS),
    emailbisonUrl: String(env.EMAILBISON_URL ?? '').trim(),
    emailbisonKeys: list(env.EMAILBISON_API_KEY),
    mcpUrl: String(env.ZAPMAIL_MCP_URL ?? '').trim() || undefined,
    loginPort: Number(env.ZAPMAIL_LOGIN_PORT) || 8765,
    zapmailScope: String(env.ZAPMAIL_SCOPE ?? '').trim() || undefined,
    onlyDomains: list(env.ONLY_DOMAINS).map(cleanHost),
    skipDomains: list(env.SKIP_DOMAINS).map(cleanHost),
    slackWebhook: String(env.SLACK_WEBHOOK_URL ?? '').trim(),
    improvmxKey: String(env.IMPROVMX_API_KEY ?? '').trim(),
    forwardTo: String(env.FORWARD_TO ?? '').trim(),
    tokenPath: join(home, 'zapmail.json'),
    statePath: env.STATE_FILE || join(home, 'state.json'),
  };
  return s;
}

/** What is missing for the chosen mode, as plain sentences. Empty when ready. */
export function missing(s) {
  const out = [];
  if (!s.emailbisonUrl) out.push('EMAILBISON_URL is not set.');
  if (!s.emailbisonKeys.length) out.push('EMAILBISON_API_KEY is not set.');
  if (s.mode !== 'watch') {
    if (!s.improvmxKey) out.push(`IMPROVMX_API_KEY is not set, and MODE=${s.mode} needs it.`);
    if (!isEmail(s.forwardTo)) out.push(`FORWARD_TO is not an email address, and MODE=${s.mode} needs it.`);
  }
  return out;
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

const row = (state, domain) => (state.domains[domain] ??= { state: 'normal', manual: false, all_down_since: null, saved_mx: null, dns_id: null, last_error: null });

// ---------------------------------------------------------------- one run

/**
 * deps: { settings, dns, inboxes(), forwarder, alert(text), store, now(), log }
 * opts: { save: true, alert: true }  (check mode passes both false)
 * Returns a plain summary object. Throws only when nothing could be judged.
 */
export async function runOnce(deps, opts = {}) {
  const s = deps.settings;
  const nowMs = (deps.now ?? Date.now)();
  const iso = new Date(nowMs).toISOString();
  const state = await deps.store.read();
  state.domains ??= {};

  // Both reads must finish before anything is judged. A throw here ends the run with no change.
  let zap = await deps.dns.domains();
  if (s.onlyDomains.length) zap = zap.filter((d) => s.onlyDomains.includes(d.domain));
  zap = zap.filter((d) => !s.skipDomains.includes(d.domain));
  const inboxes = await deps.inboxes();

  const idOf = new Map(zap.map((d) => [d.domain, d.id]));
  const health = domainHealth(inboxes, [...idOf.keys()]);
  const seen = new Set(health.map((h) => h.domain));
  for (const h of health) row(state, h.domain).dns_id = idOf.get(h.domain);

  const states = health.map((h) => ({ domain: h.domain, ...state.domains[h.domain] }));
  const plan = planFailover(health, states, { waitHours: s.waitHours, nowMs, maxFlips: MAX_FLIPS_PER_RUN });

  for (const d of plan.startClock) row(state, d).all_down_since = iso;
  for (const d of plan.clearClock) row(state, d).all_down_since = null;

  const changes = [];
  if (s.mode !== 'watch') {
    const dryRun = s.mode !== 'live';
    for (const f of plan.flip) {
      const r = row(state, f.domain);
      try {
        const res = await flipDomain({ domain: f.domain, dnsId: r.dns_id, forwardTo: s.forwardTo, savedMx: r.saved_mx }, { dns: deps.dns, forwarder: deps.forwarder, dryRun });
        if (res.done) Object.assign(r, { state: 'flipped', manual: false, saved_mx: res.saved_mx, flipped_at: iso, last_error: null });
        changes.push(res);
      } catch (e) {
        if (!dryRun) Object.assign(r, { state: 'error', last_error: e.message });
        changes.push({ domain: f.domain, action: 'flip', done: false, dry_run: dryRun, error: e.message });
      }
    }
    for (const x of plan.restore) {
      const r = row(state, x.domain);
      try {
        const res = await restoreDomain({ domain: x.domain, dnsId: r.dns_id, savedMx: r.saved_mx ?? [] }, { dns: deps.dns, dryRun });
        if (res.done) Object.assign(r, { state: 'normal', manual: false, restored_at: iso, last_error: null });
        changes.push(res);
      } catch (e) {
        if (!dryRun) Object.assign(r, { state: 'error', last_error: e.message });
        changes.push({ domain: x.domain, action: 'restore', done: false, dry_run: dryRun, error: e.message });
      }
    }
  }

  const inboxCount = new Map(health.map((h) => [h.domain, h.inboxes]));
  const newlyDown = plan.startClock.map((d) => ({ domain: d, inboxes: inboxCount.get(d) }));
  const text = alertText({ mode: s.mode, waitHours: s.waitHours, newlyDown, backUp: plan.clearClock, changes });

  state.last_run = iso;
  // Save before alerting: a saved MX must reach the disk even if Slack is down.
  if (opts.save !== false) await deps.store.write(state);
  let alerted = false;
  let alertError = null;
  if (text && opts.alert !== false && deps.alert) {
    try { await deps.alert(text); alerted = true; } catch (e) { alertError = e.message; }
  }

  return {
    at: iso,
    mode: s.mode,
    domains_checked: health.length,
    zapmail_domains_without_inboxes: [...idOf.keys()].filter((d) => !seen.has(d)).sort(),
    fully_down: health.filter((h) => h.down === h.inboxes).map((h) => h.domain),
    flipped: Object.entries(state.domains).filter(([, r]) => r.state === 'flipped').map(([d]) => d).sort(),
    newly_down: newlyDown,
    back_up: plan.clearClock,
    would_flip: s.mode === 'watch' ? [] : plan.flip,
    would_restore: s.mode === 'watch' ? [] : plan.restore,
    hold: plan.hold,
    changes,
    health,
    alert: text,
    alerted,
    alert_error: alertError,
  };
}

/** A person's own flip or restore of one domain. Marked manual, so the watch never undoes a manual flip. */
export async function manualChange(deps, action, domainArg, { yes }) {
  const s = deps.settings;
  const domain = cleanHost(domainArg);
  const state = await deps.store.read();
  state.domains ??= {};
  const zap = (await deps.dns.domains()).find((d) => d.domain === domain);
  if (!zap) throw new Error(`${domain} is not a domain in the signed-in Zapmail workspace.`);
  const r = row(state, domain);
  r.dns_id = zap.id;
  const dryRun = !yes;
  const iso = new Date((deps.now ?? Date.now)()).toISOString();
  let res;
  if (action === 'flip') {
    res = await flipDomain({ domain, dnsId: zap.id, forwardTo: s.forwardTo, savedMx: r.saved_mx }, { dns: deps.dns, forwarder: deps.forwarder, dryRun });
    if (res.done) Object.assign(r, { state: 'flipped', manual: true, saved_mx: res.saved_mx, flipped_at: iso, last_error: null });
  } else {
    res = await restoreDomain({ domain, dnsId: zap.id, savedMx: r.saved_mx ?? [] }, { dns: deps.dns, dryRun });
    if (res.done) Object.assign(r, { state: 'normal', manual: false, restored_at: iso, last_error: null });
  }
  if (res.done) await deps.store.write(state);
  return res;
}
