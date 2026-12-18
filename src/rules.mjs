// The rules, with no network and no files. Everything here is pure so it can
// be tested without touching a real account.
//
// Rules that must hold:
//  - Nothing changes in DNS unless the mode is "live". "watch" only reads inbox
//    status and alerts; "dry_run" also works out the change it would make.
//  - A domain flips only when EVERY sender inbox on it has been down for the
//    wait time, measured by this tool's own clock. One connected inbox keeps
//    the domain on its own MX.
//  - A failed or partial EmailBison read never flips or restores anything.
//  - A flip rewrites the domain's one root MX record in place, and the restore
//    rewrites the same record back. Nothing is added or deleted, because
//    Zapmail refuses to add a record it has held before, even after a delete.
//  - The original MX is saved before the first change and is what a restore
//    puts back.
//  - While a domain is flipped, replies skip the mailbox, so they never reach
//    EmailBison. They arrive only at the forward-to address.

export const MODES = ['watch', 'dry_run', 'live'];
export const DEFAULT_WAIT_HOURS = 6;
export const MIN_WAIT_HOURS = 1;
/** A mass outage should not rewrite a whole fleet's DNS in one run. */
export const MAX_FLIPS_PER_RUN = 10;

export const FORWARDER_MX = [
  { value: 'mx1.improvmx.com', priority: 10 },
  { value: 'mx2.improvmx.com', priority: 20 },
];
const isForwarderMx = (value) => /(^|\.)improvmx\.com\.?$/i.test(String(value ?? '').trim());

export const cleanMode = (v) => {
  const s = String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return MODES.includes(s) ? s : null;
};

export const cleanHost = (v) =>
  String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');

export const domainOf = (email) => {
  const s = String(email ?? '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1) return null;
  const d = cleanHost(s.slice(at + 1));
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
};

export const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? '').trim());

export const isConnectedStatus = (status) => String(status ?? '').trim().toLowerCase() === 'connected';

// ---------------------------------------------------------------- the plan

/**
 * Count inboxes per domain. Only the domains asked for; a domain with no inbox
 * found is left out, so it is never judged.
 * inboxes: [{ email, connected }]  ->  [{ domain, inboxes, down }]
 */
export function domainHealth(inboxes, domains) {
  const want = new Set(domains.map(cleanHost));
  const by = new Map();
  const seen = new Set();
  for (const i of inboxes) {
    const email = String(i.email ?? '').trim().toLowerCase();
    const d = domainOf(email);
    if (!d || !want.has(d) || seen.has(email)) continue;
    seen.add(email);
    const c = by.get(d) ?? { inboxes: 0, down: 0 };
    c.inboxes++;
    if (!i.connected) c.down++;
    by.set(d, c);
  }
  return [...by].map(([domain, c]) => ({ domain, ...c })).sort((a, b) => a.domain.localeCompare(b.domain));
}

/**
 * What one run should change.
 * health: domains whose inboxes were read in full this run.
 * states: [{ domain, state: 'normal'|'flipped'|'error', manual, all_down_since }]
 * A domain a person flipped by hand (`manual`) is left for a person to restore.
 */
export function planFailover(health, states, opts) {
  const state = new Map(states.map((s) => [s.domain, s]));
  const plan = { flip: [], restore: [], hold: [], startClock: [], clearClock: [] };
  const wait = Math.max(MIN_WAIT_HOURS, Number(opts.waitHours) || DEFAULT_WAIT_HOURS);
  for (const h of health) {
    const st = state.get(h.domain);
    if (!st || h.inboxes < 1) continue;
    const allDown = h.down === h.inboxes;
    if (!allDown) {
      if (st.all_down_since) plan.clearClock.push(h.domain);
      if (st.state === 'flipped' && !st.manual) plan.restore.push({ domain: h.domain, connected: h.inboxes - h.down });
      continue;
    }
    if (st.state === 'flipped') continue;
    const since = Date.parse(st.all_down_since ?? '');
    if (!Number.isFinite(since)) {
      plan.startClock.push(h.domain);
      plan.hold.push({ domain: h.domain, reason: `first seen fully down on this check; flips after ${wait} hours` });
      continue;
    }
    const hours = Math.max(0, (opts.nowMs - since) / 3_600_000);
    if (st.state === 'error') plan.hold.push({ domain: h.domain, reason: 'the last change failed and needs a person to look' });
    else if (hours < wait) plan.hold.push({ domain: h.domain, reason: `fully down ${hours.toFixed(1)} of ${wait} hours` });
    else plan.flip.push({ domain: h.domain, down_hours: Math.round(hours * 10) / 10, inboxes: h.inboxes });
  }
  plan.flip.sort((a, b) => b.down_hours - a.down_hours);
  const max = opts.maxFlips ?? MAX_FLIPS_PER_RUN;
  for (const extra of plan.flip.splice(max)) plan.hold.push({ domain: extra.domain, reason: `more than ${max} flips in one run; the next run takes it` });
  return plan;
}

// ---------------------------------------------------------------- DNS steps

/** The MX records at the root of the domain (never a subdomain's). */
export function rootMx(records, domain) {
  const d = cleanHost(domain);
  return records.filter((r) => String(r.type).toUpperCase() === 'MX' && cleanHost(r.name) === d);
}

/** Steps to send the domain's mail to the forwarder. `save` is the original MX to keep for the way back. */
export function flipSteps(records, domain) {
  const mx = rootMx(records, domain);
  const theirs = mx.filter((r) => !isForwarderMx(r.content));
  if (!theirs.length) return { change: [], save: null, note: 'no mailbox MX was found at the root, so there is nothing to save' };
  if (theirs.length > 1) {
    return { change: [], save: null, note: `the root has ${theirs.length} mailbox MX records; this tool only switches a domain with one` };
  }
  return {
    change: [{ record: theirs[0], to: { ...FORWARDER_MX[0] } }],
    save: [{ value: cleanHost(theirs[0].content), priority: Number(theirs[0].priority ?? 1) || 1 }],
    note: null,
  };
}

/** Steps to rewrite the forwarder's MX record back to the saved one. */
export function restoreSteps(records, domain, saved) {
  const mx = rootMx(records, domain);
  const ours = mx.filter((r) => isForwarderMx(r.content));
  if (saved.length !== 1) return { change: [], save: null, note: saved.length ? 'more than one saved MX; put it back by hand' : 'no saved MX to put back' };
  if (!ours.length) {
    const back = mx.some((r) => cleanHost(r.content) === cleanHost(saved[0].value));
    return { change: [], save: null, note: back ? 'the saved MX is already in place' : 'no forwarder MX was found at the root; look at the DNS by hand' };
  }
  return { change: [{ record: ours[0], to: saved[0] }], save: null, note: null };
}

// ---------------------------------------------------------------- one domain

/**
 * Point one domain at the forwarder. With `dryRun` it reads and reports, and changes nothing.
 * d: { domain, dnsId, forwardTo, savedMx }   deps: { dns, forwarder, dryRun }
 */
export async function flipDomain(d, deps) {
  const steps = flipSteps(await deps.dns.records(d.dnsId), d.domain);
  // Keep the first saved copy: a second flip attempt must not overwrite it with nothing.
  const saved = d.savedMx?.length ? d.savedMx : steps.save;
  const base = { domain: d.domain, action: 'flip', dry_run: deps.dryRun, to: steps.change.map((c) => c.to), from: steps.change.map((c) => c.record.content), saved_mx: saved, note: steps.note };
  if (!saved?.length) throw new Error(`${d.domain}: ${steps.note ?? 'no mailbox MX found to save'}, so nothing was changed.`);
  if (deps.dryRun) return { ...base, done: false };
  // The forwarder must know the domain before any mail is pointed at it.
  await deps.forwarder.ensure(d.domain, d.forwardTo);
  for (const c of steps.change) await deps.dns.updateMx(d.dnsId, c.record, c.to);
  return { ...base, done: true };
}

/** Put one domain's saved MX back. */
export async function restoreDomain(d, deps) {
  if (!d.savedMx?.length) throw new Error(`${d.domain}: there is no saved MX for this domain, so none can be put back.`);
  const steps = restoreSteps(await deps.dns.records(d.dnsId), d.domain, d.savedMx);
  const base = { domain: d.domain, action: 'restore', dry_run: deps.dryRun, to: steps.change.map((c) => c.to), from: steps.change.map((c) => c.record.content), saved_mx: d.savedMx, note: steps.note };
  if (!steps.change.length && steps.note !== 'the saved MX is already in place') throw new Error(`${d.domain}: ${steps.note}.`);
  if (deps.dryRun) return { ...base, done: false };
  for (const c of steps.change) await deps.dns.updateMx(d.dnsId, c.record, c.to);
  return { ...base, done: true };
}

// ---------------------------------------------------------------- alert

/**
 * The Slack message for one run, or null when nothing worth a message happened.
 * It speaks only when something changed this run: a domain seen fully down for
 * the first time, a domain with an inbox back, or an MX change tried for real.
 * Dry-run changes are left out; they changed nothing.
 */
export function alertText(run) {
  const lines = [];
  for (const d of run.newlyDown) {
    const next = run.mode === 'live'
      ? `Replies will be forwarded if it stays down ${run.waitHours} hours.`
      : 'Reply forwarding is off, so replies to it are not being rescued.';
    lines.push(`:red_circle: *${d.domain}*: all ${d.inboxes} inboxes are disconnected. ${next}`);
  }
  for (const d of run.backUp) lines.push(`:large_green_circle: *${d}*: an inbox is connected again.`);
  for (const c of run.changes) {
    if (c.dry_run) continue;
    if (c.error) lines.push(`:warning: *${c.domain}*: the ${c.action === 'flip' ? 'switch to forwarding' : 'switch back'} failed and needs a person. ${c.error}`);
    else if (c.done && c.action === 'flip') lines.push(`:incoming_envelope: *${c.domain}*: replies are now being forwarded.`);
    else if (c.done) lines.push(`:white_check_mark: *${c.domain}*: mail is back on its own mailboxes.`);
  }
  return lines.length ? ['*Sending domain watch*', ...lines].join('\n') : null;
}
