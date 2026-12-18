import test from 'node:test';
import assert from 'node:assert/strict';
import { alertText, domainHealth, domainOf, flipDomain, flipSteps, planFailover, restoreDomain, restoreSteps, rootMx } from '../src/rules.mjs';

const H = 3_600_000;
const now = Date.parse('2030-01-10T12:00:00Z');
const ago = (h) => new Date(now - h * H).toISOString();

const records = (mx) => [
  { id: 'r1', zone_id: 'z1', name: 'example.com', type: 'MX', content: mx, priority: 1 },
  { id: 'r2', zone_id: 'z1', name: 'sub.example.com', type: 'MX', content: 'mx.other.test', priority: 5 },
  { id: 'r3', zone_id: 'z1', name: 'example.com', type: 'TXT', content: 'v=spf1 include:_spf.google.com ~all' },
];

test('domainOf reads the domain and refuses junk', () => {
  assert.equal(domainOf('Ann@Example.com '), 'example.com');
  assert.equal(domainOf('no-at-sign'), null);
  assert.equal(domainOf('a@localhost'), null);
});

test('domainHealth counts each inbox once and only wanted domains', () => {
  const h = domainHealth([
    { email: 'a@example.com', connected: true },
    { email: 'A@example.com', connected: false },
    { email: 'b@example.com', connected: false },
    { email: 'c@other.test', connected: false },
  ], ['example.com']);
  assert.deepEqual(h, [{ domain: 'example.com', inboxes: 2, down: 1 }]);
});

test('a domain with one connected inbox is never flipped', () => {
  const plan = planFailover([{ domain: 'example.com', inboxes: 4, down: 3 }], [{ domain: 'example.com', state: 'normal', all_down_since: ago(99) }], { waitHours: 6, nowMs: now });
  assert.deepEqual(plan.flip, []);
  assert.deepEqual(plan.clearClock, ['example.com']);
});

test('first sight of a fully down domain starts the clock and holds', () => {
  const plan = planFailover([{ domain: 'example.com', inboxes: 4, down: 4 }], [{ domain: 'example.com', state: 'normal' }], { waitHours: 6, nowMs: now });
  assert.deepEqual(plan.startClock, ['example.com']);
  assert.deepEqual(plan.flip, []);
  assert.equal(plan.hold.length, 1);
});

test('fully down past the wait flips; before the wait holds', () => {
  const st = (h) => [{ domain: 'example.com', state: 'normal', all_down_since: ago(h) }];
  const health = [{ domain: 'example.com', inboxes: 4, down: 4 }];
  assert.equal(planFailover(health, st(7), { waitHours: 6, nowMs: now }).flip.length, 1);
  assert.equal(planFailover(health, st(2), { waitHours: 6, nowMs: now }).flip.length, 0);
});

test('a flipped domain restores on the first reconnect, unless flipped by hand', () => {
  const health = [{ domain: 'example.com', inboxes: 4, down: 3 }];
  assert.equal(planFailover(health, [{ domain: 'example.com', state: 'flipped' }], { waitHours: 6, nowMs: now }).restore.length, 1);
  assert.equal(planFailover(health, [{ domain: 'example.com', state: 'flipped', manual: true }], { waitHours: 6, nowMs: now }).restore.length, 0);
});

test('an error state waits for a person, and the flip cap holds the rest', () => {
  const health = [{ domain: 'a.test', inboxes: 1, down: 1 }, { domain: 'b.test', inboxes: 1, down: 1 }, { domain: 'c.test', inboxes: 1, down: 1 }];
  const states = [
    { domain: 'a.test', state: 'error', all_down_since: ago(50) },
    { domain: 'b.test', state: 'normal', all_down_since: ago(30) },
    { domain: 'c.test', state: 'normal', all_down_since: ago(20) },
  ];
  const plan = planFailover(health, states, { waitHours: 6, nowMs: now, maxFlips: 1 });
  assert.deepEqual(plan.flip.map((f) => f.domain), ['b.test']);
  assert.equal(plan.hold.length, 2);
});

test('rootMx ignores subdomain records', () => {
  assert.deepEqual(rootMx(records('smtp.google.com'), 'example.com').map((r) => r.id), ['r1']);
});

test('flipSteps rewrites the one mailbox MX in place and saves the original', () => {
  const s = flipSteps(records('smtp.google.com'), 'example.com');
  assert.equal(s.change.length, 1);
  assert.equal(s.change[0].record.id, 'r1');
  assert.deepEqual(s.change[0].to, { value: 'mx1.improvmx.com', priority: 10 });
  assert.deepEqual(s.save, [{ value: 'smtp.google.com', priority: 1 }]);
});

test('flipSteps refuses a root with two mailbox MX records or none', () => {
  const two = [...records('a.mail.test'), { id: 'r9', zone_id: 'z1', name: 'example.com', type: 'MX', content: 'b.mail.test', priority: 5 }];
  assert.equal(flipSteps(two, 'example.com').change.length, 0);
  assert.equal(flipSteps(records('mx1.improvmx.com'), 'example.com').save, null);
});

test('restoreSteps rewrites the forwarder record back, and knows when it is already back', () => {
  const saved = [{ value: 'smtp.google.com', priority: 1 }];
  const s = restoreSteps(records('mx1.improvmx.com'), 'example.com', saved);
  assert.equal(s.change[0].record.id, 'r1');
  assert.deepEqual(s.change[0].to, saved[0]);
  assert.equal(restoreSteps(records('smtp.google.com'), 'example.com', saved).note, 'the saved MX is already in place');
});

function fakes(mx) {
  const calls = [];
  const recs = records(mx);
  return {
    calls,
    dns: {
      records: async () => recs,
      updateMx: async (id, record, to) => { calls.push(['updateMx', id, record.id, to.value, to.priority]); record.content = to.value; record.priority = to.priority; },
    },
    forwarder: { ensure: async (d, to) => { calls.push(['ensure', d, to]); return { added: true }; } },
  };
}

test('flipDomain sets up the forwarder before it touches DNS', async () => {
  const f = fakes('smtp.google.com');
  const res = await flipDomain({ domain: 'example.com', dnsId: 'd1', forwardTo: 'replies@example.org' }, { ...f, dryRun: false });
  assert.equal(res.done, true);
  assert.deepEqual(f.calls, [['ensure', 'example.com', 'replies@example.org'], ['updateMx', 'd1', 'r1', 'mx1.improvmx.com', 10]]);
});

test('a dry run changes nothing', async () => {
  const f = fakes('smtp.google.com');
  const res = await flipDomain({ domain: 'example.com', dnsId: 'd1', forwardTo: 'replies@example.org' }, { ...f, dryRun: true });
  assert.equal(res.done, false);
  assert.deepEqual(f.calls, []);
});

test('restoreDomain puts the saved MX back and refuses without one', async () => {
  const f = fakes('mx1.improvmx.com');
  const res = await restoreDomain({ domain: 'example.com', dnsId: 'd1', savedMx: [{ value: 'smtp.google.com', priority: 1 }] }, { ...f, dryRun: false });
  assert.equal(res.done, true);
  assert.deepEqual(f.calls, [['updateMx', 'd1', 'r1', 'smtp.google.com', 1]]);
  await assert.rejects(() => restoreDomain({ domain: 'example.com', dnsId: 'd1', savedMx: [] }, { ...f, dryRun: false }));
});

test('alertText is silent when nothing changed and skips dry-run changes', () => {
  assert.equal(alertText({ mode: 'watch', waitHours: 6, newlyDown: [], backUp: [], changes: [] }), null);
  assert.equal(alertText({ mode: 'dry_run', waitHours: 6, newlyDown: [], backUp: [], changes: [{ domain: 'example.com', action: 'flip', done: false, dry_run: true }] }), null);
  const t = alertText({ mode: 'watch', waitHours: 6, newlyDown: [{ domain: 'example.com', inboxes: 4 }], backUp: ['b.test'], changes: [] });
  assert.match(t, /example\.com.*all 4 inboxes/);
  assert.match(t, /b\.test.*connected again/);
});
