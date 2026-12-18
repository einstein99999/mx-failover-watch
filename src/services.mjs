// The three plain HTTP services: EmailBison (inbox status), ImprovMX (the
// catch-all forwarder) and Slack (alerts). Each takes its key from the caller;
// nothing here reads the environment or the disk.

import { cleanHost, isConnectedStatus } from './rules.mjs';

async function readJson(res) {
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { ok: res.ok, status: res.status, body, text: text.slice(0, 300) };
}
const fail = (what, r) => new Error(`${what} failed (${r.status}): ${String(r.body?.message ?? r.body?.error ?? r.text ?? '').slice(0, 200)}`);

// ---------------------------------------------------------------- EmailBison

/**
 * Every sender inbox the given API keys can see: [{ email, connected }].
 * One key covers one EmailBison workspace. Throws on any failed page, so a
 * partial read can never be mistaken for "these inboxes are gone".
 */
export async function emailbisonInboxes({ baseUrl, apiKeys, fetch: f = fetch, maxPages = 400 }) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(base)) throw new Error('EMAILBISON_URL must start with https://');
  const out = [];
  for (const key of apiKeys) {
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    let cursor = null;
    let page = 1;
    let useCursor = true;
    for (let n = 0; n < maxPages; n++) {
      const q = new URLSearchParams(useCursor ? { pagination_type: 'cursor' } : { page: String(page) });
      if (useCursor && cursor) q.set('cursor', cursor);
      const r = await readJson(await f(`${base}/api/sender-emails?${q}`, { headers }));
      if (!r.ok) throw fail('EmailBison inbox read', r);
      const rows = Array.isArray(r.body.data) ? r.body.data : null;
      if (!rows) throw new Error('EmailBison inbox read returned no data list.');
      for (const row of rows) {
        if (row?.email) out.push({ email: String(row.email).trim().toLowerCase(), connected: isConnectedStatus(row.status) });
      }
      const meta = r.body.meta ?? {};
      if (useCursor && n === 0 && meta.next_cursor === undefined && meta.prev_cursor === undefined) {
        // An older instance ignores pagination_type and pages by number.
        useCursor = false;
      }
      if (useCursor) {
        cursor = meta.next_cursor ?? null;
        if (!cursor) break;
      } else {
        const last = Number(meta.last_page ?? 1);
        if (!rows.length || page >= last) break;
        page++;
      }
      if (n === maxPages - 1) throw new Error(`EmailBison inbox read did not finish in ${maxPages} pages.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- ImprovMX

/** ImprovMX. Docs: improvmx.com/api. Auth is basic, user "api". Aliases are addressed by id. */
export function improvmx(apiKey, opts = {}) {
  const f = opts.fetch ?? fetch;
  const base = opts.base ?? 'https://api.improvmx.com/v4';
  const headers = { Authorization: `Basic ${Buffer.from(`api:${apiKey}`).toString('base64')}`, 'Content-Type': 'application/json' };
  const call = async (path, init = {}) => readJson(await f(`${base}${path}`, { ...init, headers }));
  return {
    /** Make sure the domain is in the account with a catch-all to `forwardTo`. */
    async ensure(domain, forwardTo) {
      const d = encodeURIComponent(cleanHost(domain));
      let added = false;
      const got = await call(`/domains/${d}`);
      if (!got.ok) {
        const made = await call('/domains/', { method: 'POST', body: JSON.stringify({ domain: cleanHost(domain) }) });
        if (!made.ok) throw fail(`ImprovMX add ${domain}`, made);
        added = true;
      }
      const list = await call(`/domains/${d}/aliases/?limit=200`);
      if (!list.ok) throw fail(`ImprovMX aliases ${domain}`, list);
      const star = (list.body.aliases ?? []).find((a) => a?.alias === '*');
      if (!star) {
        const r = await call(`/domains/${d}/aliases/`, { method: 'POST', body: JSON.stringify({ alias: '*', forward: forwardTo }) });
        if (!r.ok) throw fail(`ImprovMX catch-all ${domain}`, r);
      } else if (String(star.forward ?? '').trim().toLowerCase() !== forwardTo.trim().toLowerCase()) {
        const r = await call(`/domains/${d}/aliases/${encodeURIComponent(String(star.id))}`, { method: 'PUT', body: JSON.stringify({ forward: forwardTo }) });
        if (!r.ok) throw fail(`ImprovMX catch-all ${domain}`, r);
      }
      return { added };
    },
    /** Domains the plan allows and how many are in use. Null when the account could not be read. */
    async capacity() {
      const [acct, doms] = await Promise.all([call('/account'), call('/domains/?limit=1')]);
      if (!acct.ok) return null;
      const plan = acct.body.account?.plan ?? {};
      const used = Number(doms.body?.total);
      return { plan: plan.name ?? null, limit: Number.isFinite(Number(plan.domains_limit)) ? Number(plan.domains_limit) : null, used: doms.ok && Number.isFinite(used) ? used : null };
    },
  };
}

// ---------------------------------------------------------------- Slack

/** Post one message to a Slack incoming webhook. */
export async function slackPost(webhookUrl, text, f = fetch) {
  const res = await f(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`Slack alert failed (${res.status}).`);
}
