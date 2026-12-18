#!/usr/bin/env node
// mx-failover-watch command line.

import { loadEnv, manualChange, missing, runOnce, settings, stateFile } from '../src/run.mjs';
import { emailbisonInboxes, improvmx, slackPost } from '../src/services.mjs';
import { login, tokenStore, zapmailDns, zapmailMcp } from '../src/zapmail-mcp.mjs';

const HELP = `mx-failover-watch

  login              Sign in to Zapmail in the browser (once). No API key needed.
  logout             Forget the saved Zapmail sign-in.
  check              Read everything and print what a run would see. Saves nothing, alerts nobody.
  run                One run in the mode set by MODE (watch, dry_run or live).
  loop [minutes]     Run now and then every N minutes (default 60) until stopped.
  flip <domain>      Show the MX change for one domain. Add --yes to make it.
  restore <domain>   Show the change back. Add --yes to make it.

Settings come from the environment or a .env file. See .env.example.
`;

function build(s) {
  const store = tokenStore(s.tokenPath);
  const dns = zapmailDns(zapmailMcp({ store, mcpUrl: s.mcpUrl }));
  return {
    settings: s,
    dns,
    inboxes: () => emailbisonInboxes({ baseUrl: s.emailbisonUrl, apiKeys: s.emailbisonKeys }),
    forwarder: s.improvmxKey ? improvmx(s.improvmxKey) : { ensure: async () => { throw new Error('IMPROVMX_API_KEY is not set.'); } },
    alert: s.slackWebhook ? (text) => slackPost(s.slackWebhook, text) : null,
    store: stateFile(s.statePath),
  };
}

const print = (o) => console.log(JSON.stringify(o, null, 2));

function ready(s) {
  const gaps = missing(s);
  if (gaps.length) throw new Error(`Not ready:\n  ${gaps.join('\n  ')}`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const rest = args.filter((a) => !a.startsWith('--'));
  if (!cmd || cmd === 'help' || flags.has('--help')) { console.log(HELP); return; }
  const s = settings(await loadEnv());

  if (cmd === 'login') {
    await login({ mcpUrl: s.mcpUrl, store: tokenStore(s.tokenPath), port: s.loginPort, scope: s.zapmailScope, open: !flags.has('--no-browser') });
    console.error(`Signed in. The token is saved in ${s.tokenPath} (not in this folder).`);
    return;
  }
  if (cmd === 'logout') {
    await tokenStore(s.tokenPath).clear();
    console.error('The saved Zapmail sign-in was removed from this computer.');
    return;
  }
  if (cmd === 'check') {
    ready({ ...s, mode: 'watch' });
    print(await runOnce(build({ ...s, mode: 'watch' }), { save: false, alert: false }));
    return;
  }
  if (cmd === 'run') {
    ready(s);
    print(await runOnce(build(s)));
    return;
  }
  if (cmd === 'loop') {
    ready(s);
    const minutes = Math.max(5, Number(rest[0]) || 60);
    const deps = build(s);
    for (;;) {
      try {
        const r = await runOnce(deps);
        console.log(`${r.at} mode=${r.mode} checked=${r.domains_checked} fully_down=${r.fully_down.length} flipped=${r.flipped.length} changes=${r.changes.length}${r.alert_error ? ` alert_error=${r.alert_error}` : ''}`);
      } catch (e) {
        // A failed run changes nothing. Say so and try again next time.
        console.error(`${new Date().toISOString()} run failed, nothing changed: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, minutes * 60_000));
    }
  }
  if (cmd === 'flip' || cmd === 'restore') {
    if (!rest[0]) throw new Error(`Usage: ${cmd} <domain> [--yes]`);
    const live = { ...s, mode: 'live' };
    if (cmd === 'flip') ready(live);
    const res = await manualChange(build(live), cmd, rest[0], { yes: flags.has('--yes') });
    print(res);
    if (!res.done) console.error('Nothing was changed. Add --yes to make this change.');
    return;
  }
  throw new Error(`Unknown command "${cmd}".\n\n${HELP}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
