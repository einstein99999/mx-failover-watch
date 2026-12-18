import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manualChange, missing, parseEnvFile, runOnce, settings, stateFile } from '../src/run.mjs';

const H = 3_600_000;
const T0 = Date.parse('2030-01-10T00:00:00Z');

function world({ mode = 'watch', env = {} } = {}) {
  const w = {
    now: T0,
    status: { 'a@example.com': true, 'b@example.com': true, 'c@other.test': true },
    mx: { d1: 'smtp.google.com', d2: 'mx.mailhost.test' },
    calls: [],
    alerts: [],
    state: { domains: {} },
    inboxFail: false,
  };
  const names = { d1: 'example.com', d2: 'other.test', d3: 'empty.test' };
  w.deps = {
    settings: settings({ MODE: mode, EMAILBISON_URL: 'https://bison.test', EMAILBISON_API_KEY: 'k', IMPROVMX_API_KEY: 'i', FORWARD_TO: 'replies@example.org', MXW_HOME: '/nonexistent', ...env }),
    now: () => w.now,
    dns: {
      domains: async () => Object.entries(names).map(([id, domain]) => ({ id, domain })),
      records: async (id) => [{ id: `mx-${id}`, zone_id: 'z', name: names[id], type: 'MX', content: w.mx[id], priority: 1 }],
      updateMx: async (id, record, to) => { w.calls.push(`mx ${names[id]} -> ${to.value}`); w.mx[id] = to.value; },
    },
    inboxes: async () => {
      if (w.inboxFail) throw new Error('EmailBison inbox read failed (500)');
      return Object.entries(w.status).map(([email, connected]) => ({ email, connected }));
    },
    forwarder: { ensure: async (d) => { w.calls.push(`ensure ${d}`); return { added: true }; } },
    alert: async (t) => { w.alerts.push(t); },
    store: { read: async () => structuredClone(w.state), write: async (s) => { w.state = structuredClone(s); } },
  };
  w.down = (d) => { for (const e of Object.keys(w.status)) if (e.endsWith(`@${d}`)) w.status[e] = false; };
  return w;
}

test('watch mode alerts once when a domain goes fully down and never touches DNS', async () => {
  const w = world();
  let r = await runOnce(w.deps);
  assert.equal(r.domains_checked, 2);
  assert.deepEqual(r.zapmail_domains_without_inboxes, ['empty.test']);
  assert.equal(r.alert, null);

  w.down('example.com');
  r = await runOnce(w.deps);
  assert.deepEqual(r.newly_down, [{ domain: 'example.com', inboxes: 2 }]);
  assert.equal(w.alerts.length, 1);

  w.now += 24 * H;
  r = await runOnce(w.deps);
  assert.equal(w.alerts.length, 1, 'no repeat alert while it stays down');
  assert.deepEqual(r.would_flip, []);
  assert.deepEqual(w.calls, []);

  w.status['a@example.com'] = true;
  r = await runOnce(w.deps);
  assert.deepEqual(r.back_up, ['example.com']);
  assert.equal(w.alerts.length, 2);
  assert.deepEqual(w.calls, []);
});

test('dry_run reports the flip it would make and changes nothing', async () => {
  const w = world({ mode: 'dry_run' });
  w.down('example.com');
  await runOnce(w.deps);
  w.now += 7 * H;
  const r = await runOnce(w.deps);
  assert.equal(r.would_flip.length, 1);
  assert.equal(r.changes[0].dry_run, true);
  assert.deepEqual(w.calls, []);
  assert.equal(w.state.domains['example.com'].state, 'normal');
});

test('live flips after the wait, saves the MX, and restores on reconnect', async () => {
  const w = world({ mode: 'live' });
  w.down('example.com');
  await runOnce(w.deps);
  w.now += 5 * H;
  await runOnce(w.deps);
  assert.deepEqual(w.calls, [], 'not yet 6 hours');

  w.now += 2 * H;
  let r = await runOnce(w.deps);
  assert.deepEqual(w.calls, ['ensure example.com', 'mx example.com -> mx1.improvmx.com']);
  assert.deepEqual(w.state.domains['example.com'].saved_mx, [{ value: 'smtp.google.com', priority: 1 }]);
  assert.deepEqual(r.flipped, ['example.com']);
  assert.equal(w.mx.d2, 'mx.mailhost.test', 'the healthy domain was not touched');

  w.now += H;
  await runOnce(w.deps);
  assert.equal(w.calls.length, 2, 'a flipped domain is left alone while it stays down');

  w.status['b@example.com'] = true;
  r = await runOnce(w.deps);
  assert.equal(w.calls.at(-1), 'mx example.com -> smtp.google.com');
  assert.equal(w.state.domains['example.com'].state, 'normal');
  assert.deepEqual(r.flipped, []);
});

test('a failed EmailBison read ends the run with nothing changed or saved', async () => {
  const w = world({ mode: 'live' });
  w.down('example.com');
  await runOnce(w.deps);
  w.now += 9 * H;
  w.inboxFail = true;
  const before = structuredClone(w.state);
  await assert.rejects(() => runOnce(w.deps), /EmailBison/);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.state, before);
});

test('a failed flip marks the domain as needing a person and does not retry by itself', async () => {
  const w = world({ mode: 'live' });
  w.deps.forwarder.ensure = async () => { throw new Error('ImprovMX add example.com failed (402): plan limit'); };
  w.down('example.com');
  await runOnce(w.deps);
  w.now += 7 * H;
  const r = await runOnce(w.deps);
  assert.match(r.changes[0].error, /plan limit/);
  assert.equal(w.state.domains['example.com'].state, 'error');
  assert.equal(w.mx.d1, 'smtp.google.com');
  w.now += H;
  assert.deepEqual((await runOnce(w.deps)).changes, []);
});

test('check mode saves nothing and alerts nobody', async () => {
  const w = world();
  w.down('example.com');
  const r = await runOnce(w.deps, { save: false, alert: false });
  assert.ok(r.alert);
  assert.deepEqual(w.alerts, []);
  assert.deepEqual(w.state, { domains: {} });
});

test('ONLY_DOMAINS and SKIP_DOMAINS narrow what is watched', async () => {
  const w = world({ env: { ONLY_DOMAINS: 'example.com, other.test', SKIP_DOMAINS: 'other.test' } });
  const r = await runOnce(w.deps);
  assert.deepEqual(r.health.map((h) => h.domain), ['example.com']);
});

test('a manual flip needs --yes, is marked manual, and the watch does not undo it', async () => {
  const w = world({ mode: 'live' });
  let res = await manualChange(w.deps, 'flip', 'example.com', { yes: false });
  assert.equal(res.done, false);
  assert.deepEqual(w.calls, []);
  res = await manualChange(w.deps, 'flip', 'Example.com', { yes: true });
  assert.equal(res.done, true);
  await runOnce(w.deps);
  assert.equal(w.mx.d1, 'mx1.improvmx.com', 'inboxes are connected, yet a manual flip stays');
  res = await manualChange(w.deps, 'restore', 'example.com', { yes: true });
  assert.equal(w.mx.d1, 'smtp.google.com');
  await assert.rejects(() => manualChange(w.deps, 'flip', 'not-mine.test', { yes: true }), /not a domain/);
});

test('settings: defaults, missing keys, and env file parsing', () => {
  const s = settings({ MXW_HOME: '/x' });
  assert.equal(s.mode, 'watch');
  assert.equal(s.waitHours, 6);
  assert.equal(s.tokenPath, join('/x', 'zapmail.json'));
  assert.equal(missing(s).length, 2);
  assert.equal(missing(settings({ MXW_HOME: '/x', MODE: 'live', EMAILBISON_URL: 'https://b.test', EMAILBISON_API_KEY: 'a,b' })).length, 2);
  assert.throws(() => settings({ MODE: 'yolo' }));
  assert.deepEqual(parseEnvFile('# c\nA=1\n B = "two words" \nbad line\n'), { A: '1', B: 'two words' });
});

test('the state file is written private and a broken one stops the run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mxw-'));
  const path = join(dir, 'sub', 'state.json');
  const sf = stateFile(path);
  assert.deepEqual(await sf.read(), { domains: {} });
  await sf.write({ domains: { 'example.com': { state: 'flipped' } } });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).domains['example.com'].state, 'flipped');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writeFile(path, '{ not json');
  await assert.rejects(() => sf.read(), /could not be read/);
});
