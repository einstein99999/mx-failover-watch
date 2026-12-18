# mx-failover-watch

Keeps prospect replies from vanishing when a cold email sending domain loses its inboxes.

It runs on its own, on your computer or a small server. Every hour it reads your sender inboxes from EmailBison and your domains from Zapmail. When every inbox on a domain is disconnected, it tells you in Slack. If you turn forwarding on, it also points that domain's MX at an ImprovMX catch-all, so replies land in an inbox you pick, and points it back when an inbox reconnects.

For people who send with **EmailBison** and host the sending domains in **Zapmail**.

## What it does

| Mode | Reads inbox status | Slack alert | Changes DNS |
| --- | --- | --- | --- |
| `watch` (default) | yes | yes | no |
| `dry_run` | yes | yes | no, it prints the change it would make |
| `live` | yes | yes | yes |

The rule in `live`:

1. Every sender inbox on a domain is "not connected" in EmailBison.
2. It stays that way for `WAIT_HOURS` (6 by default), by this tool's own clock.
3. The domain's one root MX record is rewritten to `mx1.improvmx.com`, after the domain has been added to ImprovMX with a catch-all to `FORWARD_TO`.
4. On the first run that sees an inbox connected again, the same record is rewritten back to the MX that was saved in step 3.

One connected inbox keeps a domain on its own mail. A failed read of EmailBison or Zapmail ends the run with nothing changed.

## What you need

- Node.js 20 or newer. No packages to install.
- An EmailBison API key for each workspace you want watched.
- A Zapmail account. You sign in through the browser once. No Zapmail API key is used.
- Optional: a Slack incoming webhook URL for alerts.
- For `dry_run` and `live` only: an ImprovMX API key on a plan that covers your domain count, and an inbox to forward to.

## Quick start

About ten minutes. Nothing here changes DNS.

**1. Get the code.** You need [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/einstein99999/mx-failover-watch.git
cd mx-failover-watch
cp .env.example .env
```

**2. Fill in `.env`.** Open it in any text editor.

- `EMAILBISON_URL`: the address you log in to EmailBison at, with `https://`.
- `EMAILBISON_API_KEY`: in EmailBison, open Settings, then API, and create a key. A key covers one workspace. For several workspaces, paste the keys with commas between them.
- `SLACK_WEBHOOK_URL` (optional): in Slack, create an [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel that should get alerts, and paste its URL.
- Leave `MODE=watch`.

**3. Sign in to Zapmail.**

```sh
node bin/cli.mjs login
```

Your browser opens Zapmail's approval page. Approve it, then come back to the terminal. There is no Zapmail key to paste.

**4. Look before you schedule.**

```sh
node bin/cli.mjs check
```

This reads everything, saves nothing and alerts nobody. You get one entry per domain:

```json
"health": [
  { "domain": "example.com", "inboxes": 4, "down": 0 },
  { "domain": "example.org", "inboxes": 4, "down": 4 }
]
```

`down` equal to `inboxes` means the whole domain is disconnected. Zapmail domains with no sender inbox in EmailBison are listed under `zapmail_domains_without_inboxes` and are never judged.

**5. Leave it running.**

```sh
node bin/cli.mjs loop 60
```

That checks now and every 60 minutes. You get one Slack message when a domain goes fully down and one when an inbox comes back. See [Run it](#run-it) for cron and launchd.

**6. Turn on forwarding later, when you want it.** Create an [ImprovMX](https://improvmx.com) account on a plan that covers your domain count, add `IMPROVMX_API_KEY` and `FORWARD_TO` to `.env`, and set `MODE=dry_run`. Read what it says it would do. Then read [Read this before you set MODE=live](#read-this-before-you-set-modelive) and switch to `MODE=live`.

### The Zapmail sign-in

The tool talks to Zapmail through its MCP server (`https://mcp.zapmail.ai/mcp`), the same one Claude and Cursor connect to. `login` registers this tool as a client, opens Zapmail's consent page, and catches the result on `http://127.0.0.1:8765/callback`. Set `ZAPMAIL_LOGIN_PORT` if that port is taken.

The tool asks Zapmail for one scope, `domains`. It does not ask for mailboxes, inbox, billing, webhooks or credentials. It calls three Zapmail tools and nothing else: `list_domains`, `get_user_dns_records` and `update_user_dns_records`. It cannot buy, delete or send anything.

It works in the workspace that is active on your Zapmail login. Your Zapmail role must be Editor or higher for `live`.

Zapmail's access token lasts an hour and the refresh token 60 days. The tool refreshes by itself on every run, so a tool that runs hourly stays signed in. If it sits unused for 60 days, run `login` again.

On a server with no browser, run `login` on your own computer and copy `~/.config/mx-failover-watch/zapmail.json` to the same path on the server. Run the tool in one place only after that: a refreshed token replaces the old one.

## Run it

```sh
node bin/cli.mjs run        # one run, in the mode set by MODE
node bin/cli.mjs loop 60    # run now and every 60 minutes until stopped
```

Pick one way to keep it going:

- `loop` under a process manager (pm2, systemd, a tmux pane).
- `run` from cron. See [examples/crontab.txt](examples/crontab.txt).
- `run` from launchd on a Mac. See [examples/launchd.plist](examples/launchd.plist).

A hosted scheduler with a fresh disk on each run (GitHub Actions and the like) does not fit: the Zapmail token and the saved MX live in files that must survive between runs.

### By hand

```sh
node bin/cli.mjs flip example.com          # shows the change, makes none
node bin/cli.mjs flip example.com --yes    # makes it
node bin/cli.mjs restore example.com --yes # puts the saved MX back
```

A domain you flip by hand stays flipped until you restore it by hand.

## Settings

| Name | Meaning |
| --- | --- |
| `MODE` | `watch`, `dry_run` or `live`. Default `watch`. |
| `WAIT_HOURS` | Hours a domain must be fully down before a flip. Default 6, minimum 1. |
| `EMAILBISON_URL` | Your EmailBison address, with `https://`. |
| `EMAILBISON_API_KEY` | One key per workspace, comma separated. |
| `ONLY_DOMAINS` / `SKIP_DOMAINS` | Narrow the Zapmail domains that are watched. |
| `SLACK_WEBHOOK_URL` | Where alerts go. Leave empty for none. |
| `IMPROVMX_API_KEY` | Needed for `dry_run` and `live`. |
| `FORWARD_TO` | The inbox that receives forwarded replies. |
| `ZAPMAIL_LOGIN_PORT` | Loopback port for the sign-in. Default 8765. |
| `ZAPMAIL_SCOPE` | Scope asked for at sign-in. Default `domains`. |
| `MXW_HOME` | Folder for the token and state files. Default `~/.config/mx-failover-watch`. |

Settings are read from the real environment first, then `./.env`, then `.env` in the `MXW_HOME` folder.

## Where your secrets live

Nothing secret belongs in this folder except `.env`, and `.gitignore` blocks it.

- `~/.config/mx-failover-watch/zapmail.json`: the Zapmail token. Written with owner-only permissions.
- `~/.config/mx-failover-watch/state.json`: per-domain state, including the MX saved before a flip. Keep it. It is what a restore puts back.
- `.env`: your EmailBison key, ImprovMX key and Slack webhook.

`node bin/cli.mjs logout` deletes the Zapmail token from the computer.

## Read this before you set MODE=live

- **Replies skip EmailBison while a domain is flipped.** They reach `FORWARD_TO` and nowhere else. The mailbox and the EmailBison thread never see them.
- **"Not connected" in EmailBison does not always mean the mailbox is dead.** An expired sign-in shows the same way, and that mailbox still receives mail at Google or Microsoft. Forwarding helps when the mailbox itself is gone. The wait time is your guard against flipping on a short outage.
- **A flip covers the whole domain.** Every address on it forwards to one inbox.
- **Only a domain with exactly one root MX record is flipped.** Google Workspace domains from Zapmail have one (`smtp.google.com`). A domain with several mailbox MX records is reported and left alone.
- **Zapmail refuses to re-add a DNS record it has held before, even after you delete it.** That is why this tool never adds or deletes MX records. It rewrites the one record in place, both ways.
- **Zapmail rewrites the SPF record's id on an MX edit.** The content stayed the same in our test. Look at SPF after your first flip.
- **A failed change is not retried.** The domain is marked `error`, Slack is told, and it waits for you. Fix the cause, then set its `state` back to `normal` in `state.json`, or flip and restore by hand.
- **At most 10 domains are flipped in one run.** The rest wait for the next run.
- Maildoso and other hosts are out of scope. This tool changes DNS through Zapmail only.

Start in `watch`. Move to `dry_run` and read the output. Then try `flip` and `restore` by hand on one domain you can afford to test, send it a message from an outside address, and confirm it arrives at `FORWARD_TO`. Go `live` after that.

## What has been tested, and what has not

Tested live against real accounts, through the Zapmail MCP tools:

- Reading a domain's DNS records and rewriting the root MX in place to `mx1.improvmx.com` and back.
- Mail to a domain whose MX pointed at ImprovMX arrived at the catch-all inbox in about three seconds.
- The same rules ran in production inside a larger app in `watch` mode.

Covered by the test suite here with stand-in servers, and not yet run by this standalone tool against the live services:

- The Zapmail browser sign-in, token refresh and the MCP calls. The live server's sign-in metadata and client registration were checked and match what the tool sends.
- The EmailBison read, the ImprovMX set up, and the Slack post.

Run `check` and `dry_run` on your own account before you trust it. Open an issue if a live response does not match.

```sh
npm test
```

## License

MIT. No warranty. This tool can change the MX records of live sending domains. You run it at your own risk.
