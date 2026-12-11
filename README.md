<div align="center">
  <img src="brand/out/banner-1400x560.png" alt="apps of agents: your apps, connected to your dot" width="100%" />
  <h1>apps of agents</h1>
  <p>Bring your apps to your OpenAI dot and to Claude.</p>
  <p>
    <b>Self-hosted MCP for Discord, Telegram, WhatsApp and Reddit, connected through your own Secure MCP
    Tunnel or as Claude custom connectors.</b><br />
    The tunnel is outbound only: no public server, no open ports. Claude and Claude Duet connect
    through a public HTTPS address you choose.
  </p>
  <p>
    <a href="https://github.com/rokrokss/apps-of-agents/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/rokrokss/apps-of-agents/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-245d47" /></a>
    <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-6e8c64" />
    <img alt="macOS and Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-8aa77e" />
  </p>
  <p>
    <a href="#installation">Install</a> · <a href="#local-setup-center">Setup center</a> ·
    <a href="discord/README.md">Discord</a> · <a href="telegram/README.md">Telegram</a> ·
    <a href="whatsapp/README.md">WhatsApp</a> · <a href="reddit/README.md">Reddit</a> ·
    <a href="core/docs/claude-connector.md">Claude</a> ·
    <a href="core/docs/architecture.md">Architecture</a> ·
    <a href="CONTRIBUTING.md">Contributing</a> · <a href="README.ko.md">한국어</a>
  </p>
</div>

## Intro

[dots](https://openai.com/index/introducing-dots/) are OpenAI's always-on agents in ChatGPT, and
they reach your apps through plugins. apps of agents adds the apps you run yourself: each
integration is a local MCP server on your computer, and Secure MCP Tunnel connects supported OpenAI
clients to it without a public server. The same apps also work in Claude and Claude Duet as custom
connectors, through one connector on your computer that you approve each sign-in for. One command
line and one local setup page manage them all.

| Integration          | Location                                                                             | What it provides                                                          |
| -------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **Discord**          | [Built in](discord/)                                                                 | All **99 upstream MCP tools**, through Secure MCP Tunnel, Claude or stdio |
| **Telegram**         | [Built in](telegram/)                                                                | All **139 upstream tools**, personal account via Telethon                 |
| **WhatsApp**         | [Built in](whatsapp/)                                                                | All **17 upstream tools**, personal linked device via whatsmeow           |
| **Reddit**           | [Built in](reddit/)                                                                  | **7 tools** for one subreddit you moderate, through a Devvit bridge       |
| **KakaoTalk Bridge** | [External project](https://github.com/rokrokss/kakaotalk-bridge)                     | Follow its own installation and connection guide                          |
| **Recly Events**     | [External project](https://github.com/rokrokss/recly/blob/main/docs/recly-events.md) | Follow its own events setup guide                                         |

Discord includes messaging, channels, members, roles, moderation, forums, webhooks, scheduled-event
management, invitations, and DMs. It does **not** implement MCP Events. Discord scheduled-event
tools remain available.

## How it works

<p align="center">
  <img src="brand/out/how-it-works.png" alt="Your app account, apps of agents on your computer, Secure MCP Tunnel, then your dot in ChatGPT" width="100%" />
</p>

Your credentials and account sessions stay in a private data directory on your computer. With an
OpenAI tunnel, the official tunnel-client only makes an outbound HTTPS connection to OpenAI, so
there is no port to open or forward, no reverse proxy, and nothing to expose with ngrok, Cloudflare
Tunnel, or Tailscale Funnel. Nothing apps of agents runs for it is reachable from the internet. You
add the tunnel to ChatGPT as a custom MCP server.

Claude connects from Anthropic's cloud instead, so using apps from Claude publishes one thing: the
connector, behind Tailscale Funnel or your own HTTPS reverse proxy. Claude signs in with OAuth and
you approve each sign-in on your computer; the setup center and approvals stay local. See the
[architecture](core/docs/architecture.md) for process and credential details and the
[Claude guide](core/docs/claude-connector.md) for the connector.

## Installation

```sh
git clone https://github.com/rokrokss/apps-of-agents.git
cd apps-of-agents
pnpm install --frozen-lockfile
pnpm build
```

| Requirement                                                                    | Used by                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------- |
| Node.js 24+ and pnpm 10                                                        | Everything                                  |
| [tunnel-client](https://github.com/openai/tunnel-client#install-with-homebrew) | Every OpenAI tunnel                         |
| [Tailscale](https://tailscale.com/download) or your own HTTPS reverse proxy    | The Claude connector                        |
| [uv](https://docs.astral.sh/uv/)                                               | Telegram and WhatsApp (fetches Python 3.12) |
| Go 1.26+ and a C compiler                                                      | WhatsApp bridge                             |

<details>
<summary><strong>macOS: install every requirement with Homebrew</strong></summary>

```sh
xcode-select --install
brew install node pnpm uv go openai/tools/tunnel-client
```

`xcode-select` provides the C compiler.

</details>

<details>
<summary><strong>Standalone <code>apps-of-agents</code> command</strong></summary>

Run `pnpm link --global` after building. Its global bin directory must be on your PATH; keep this
checkout in place. There is no published npm release yet.

</details>

<details>
<summary><strong>Laptops and multiple machines</strong></summary>

- Set up each machine separately and sign in to Telegram and WhatsApp there with a QR code. Do not
  copy the private data directory (`~/Library/Application Support/apps-of-agents` on macOS): it
  holds absolute paths and locally built binaries, and a Telegram session used from two machines at
  once fails with a duplicate-session error.
- Run one active client per tunnel ID. Give each machine its own tunnel IDs, or stop the old one
  first.
- Stopping a tunnel does not revoke an account session. Remove machines you no longer use from the
  Telegram and WhatsApp device lists.
- A sleeping laptop disconnects its tunnels and the Claude connector. `caffeinate -i` prevents idle
  sleep while it runs; it does not prevent sleep when the lid is closed.

</details>

## Local setup center

After [installation](#installation), run:

```sh
pnpm apps-of-agents ui
```

<p align="center">
  <img src="brand/out/setup-center.png" alt="The local setup center overview with Discord, Telegram, WhatsApp, and Reddit" width="100%" />
</p>

The local setup center guides Discord, Telegram, WhatsApp, and Reddit account and tunnel
configuration, live status, start/stop controls, and adding the app to ChatGPT. For Reddit it also
walks through the bridge app on Reddit and shows the bot ID to enter there. Telegram and WhatsApp
show QR codes here to scan with your phone, refresh expired codes, and start the tunnel after
account approval. Telegram may request its two-step password; it is used only for that login and is
not saved. You can cancel login or return to it after refreshing the page. The **Claude** section
saves the connector's public address and apps, starts and stops it, lists the URLs to add to Claude,
and approves or denies the codes Claude's sign-in page shows.

<p align="center">
  <img src="brand/out/telegram-login.png" alt="Signing in to Telegram with a QR code" width="49%" />
  <img src="brand/out/discord-ready.png" alt="A ready Discord tunnel and the steps to add it to ChatGPT" width="49%" />
</p>

Existing CLI settings are reused; leave credential fields blank to keep saved keys. Stop a running
tunnel before editing its settings or signing in again. Each app needs its own tunnel ID, or none to
use it from Claude only. The CLI remains available for terminal setup and automation. KakaoTalk and
Recly link to their own guides. Tunnel readiness is separate from a successful tool call: try the
suggested question in ChatGPT to verify account access. The setup center does not record AI
tool-call success.

The page is served only on `127.0.0.1:3210`. Keep the printed setup link private: its fragment
grants access to the management API. Credentials are saved in the same private files as the CLI and
are never returned by the web API. The setup center must stay running for setup jobs; refreshing or
closing the browser does not cancel them. Stopping this UI server cancels pending account logins and
leaves started MCP tunnels running. After a computer reboot, start the tunnels again.

Use `ui --no-open` to print the link without opening a browser, `ui --port 0` to pick a free port,
or `--home /path/to/data ui` to select an existing data directory. There is no remote/public UI
mode; the Claude connector publishes only its OAuth and MCP routes.

## Start with Discord

You need a Discord bot token and, for ChatGPT, an OpenAI tunnel ID with its runtime key. To use
Discord only from [Claude](#claude-and-claude-duet), leave the tunnel ID blank.

```sh
pnpm apps-of-agents discord setup
pnpm apps-of-agents discord start
pnpm apps-of-agents discord status
```

Setup collects keys with hidden input. Enable **Message Content** and **Server Members** intents in
the Discord Developer Portal and invite the bot to your server. Every tool is exposed; Discord
permissions and role hierarchy determine which actions the bot can perform.

Once status reports `ready: true`, open ChatGPT Plugins → **Add custom MCP server** → **Tunnel**,
select your tunnel, and choose **No authentication**. The tunnel's access controls protect this
private connection. Associate the tunnel with your ChatGPT workspace so it appears in the picker.

Try: “List my Discord servers and the channels in this server.”

## Telegram and WhatsApp

All MCP implementations live in this repository: `discord/server`, `telegram/server`,
`whatsapp/server` + `whatsapp/bridge`, and `reddit/`. No external MCP package or checkout is needed
at runtime. Telegram/WhatsApp setup installs locked libraries using `uv` and builds the local
WhatsApp bridge (see [requirements](#installation)). Use a separate tunnel ID for each app.

```sh
pnpm apps-of-agents telegram setup
pnpm apps-of-agents telegram login
pnpm apps-of-agents telegram start
pnpm apps-of-agents telegram status

pnpm apps-of-agents whatsapp setup
pnpm apps-of-agents whatsapp login
pnpm apps-of-agents whatsapp start
pnpm apps-of-agents whatsapp status
```

Telegram setup needs an API ID/hash from `my.telegram.org`. The setup center displays the QR code
locally; the CLI `login` command displays it in the terminal. Telegram may also request its two-step
password, which is never saved. Credentials and persistent sessions stay in the private data
directory. The tools act as your personal account. Follow the [Telegram](telegram/README.md) and
[WhatsApp](whatsapp/README.md) guides for setup and file access.

Both provide `status`, `stop`, `restart`, `logs`, `doctor`, `tools`, and local `mcp` commands.
WhatsApp supervises its Go bridge and Python MCP together. Optional transcription services/models
are not provisioned, and neither integration adds OpenAI MCP Events delivery.

## Reddit

Reddit works in **one subreddit you moderate**. Reddit's Data API is closing to new apps, so a small
[Devvit app](reddit/devvit/README.md) that you install in the subreddit does the Reddit side, and it
talks to this computer through two private Discord channels. You need that app, the two channels, a
Discord bot for this computer (your Discord integration's bot works), and a separate tunnel.

```sh
pnpm apps-of-agents reddit setup --outbox-channel <id> --inbox-channel <id> --bridge-bot <id>
pnpm apps-of-agents reddit start
pnpm apps-of-agents reddit status
```

Setup checks that the bot can read both channels and prints its user ID; enter that ID as **Agent
bot user ID** in the bridge's install settings on Reddit, or the bridge ignores every request. Posts
and replies come from the bridge's app account and, by default, wait for a moderator to approve them
in Reddit. Reddit is the one integration with an OpenAI MCP Event: `reddit.draft.finished` wakes a
subscribed dot when a draft is posted, rejected, failed or expired. See the
[Reddit guide](reddit/README.md) for the seven tools, the event and their limits.

## Claude and Claude Duet

Claude reaches the same apps as custom connectors. One connector process on your computer serves
each app you choose at `https://<your public address>/<app>/mcp`, behind Tailscale Funnel or your
own HTTPS reverse proxy. Claude Duet uses your Claude account's connectors, so it needs nothing
more.

```sh
pnpm apps-of-agents claude setup --tailscale --apps discord,telegram
tailscale funnel --bg 3220      # your step: publish the connector port
pnpm apps-of-agents claude start
pnpm apps-of-agents claude status
```

In claude.ai, open **Plugins → Add → Add custom connector**, paste an app's URL as the **Server
URL**, keep **Claude's OAuth client (CIMD)**, and choose **Add**. Claude's sign-in page shows a
code; approve it in the setup center or with `claude approve CODE`. An approved connection can use
every tool of that app. Claude asks you to sign in again after 30 days, and Duet needs this
computer, the connector and the public address to stay on.

An app can keep its OpenAI tunnel: the connector then runs the app's one MCP process and the tunnel
relays to it. See the [Claude guide](core/docs/claude-connector.md) for setup, what is exposed and
managing connections.

## Everyday commands

All apps use `setup → start → status`; Telegram and WhatsApp add QR `login` after setup. Common
command names, help order, setup summaries and startup hints are shared. Replace `discord` below
with `telegram`, `whatsapp` or `reddit` for the same operations.

```sh
pnpm apps-of-agents list
pnpm apps-of-agents discord tools
pnpm apps-of-agents discord doctor
pnpm apps-of-agents discord doctor --live
pnpm apps-of-agents discord logs --follow
pnpm apps-of-agents discord restart
pnpm apps-of-agents discord stop
```

`doctor` checks local setup. Use `doctor --live` for account checks with these prerequisites;
diagnostics never start or stop a tunnel for you:

| App      | Before `doctor --live`                                               |
| -------- | -------------------------------------------------------------------- |
| Discord  | Tunnel may be running or stopped; the bot token is checked directly. |
| Telegram | Run `telegram stop`; run `telegram start` again afterward.           |
| WhatsApp | Run `whatsapp start`; live checks use the running bridge.            |
| Reddit   | Tunnel may be running or stopped; checks the bot and both channels.  |

`start` uses official tunnel-client background process management. Closing the terminal does not
stop it. **After a reboot, run `start` again**, and `claude start` if you use Claude; this version
does not install a login or boot service. The host must remain online.

Setup, status, tools, and diagnostics offer `--json`. Use `--home <path>` or `APPS_OF_AGENTS_HOME`
for an isolated installation. KakaoTalk and Recly remain external projects; this CLI does not change
their installations.

## Project status

This is the first implementation. macOS has local CLI and MCP contract coverage; CI is configured
for macOS and Linux on Node 24. Real account logins and app/tunnel/dot round trips require your
credentials and have not been verified in this checkout. The Reddit bridge was verified on Reddit
(request, approval, post, and inbox edits and deletions); the Reddit MCP's tunnel and dot round
trip, including MCP Events delivery, has not been. The Claude connector's OAuth and MCP were tested
locally with a Claude-like client and Claude's real client metadata document; connecting from
claude.ai and using the tools from Claude Duet have not been verified. Windows and automatic startup
are follow-up work.

```sh
pnpm test       # Build, real stdio tool parity, isolated lifecycle tests
pnpm test:servers # Build local Python/Go servers and verify all tool schemas (no login)
pnpm check      # Formatting and TypeScript
pnpm audit --prod
```

## Credits and license

Built on [PaSympa/discord-mcp](https://github.com/PaSympa/discord-mcp), inspired by
[PR #151](https://github.com/PaSympa/discord-mcp/pull/151) and the
[KakaoTalk Bridge CLI](https://github.com/rokrokss/kakaotalk-bridge). See
[upstream provenance](discord/UPSTREAM.md) and [license notices](THIRD_PARTY_NOTICES.md).

The local Telegram implementation derives from
[chigwell/telegram-mcp](https://github.com/chigwell/telegram-mcp); WhatsApp derives from
[verygoodplugins/whatsapp-mcp](https://github.com/verygoodplugins/whatsapp-mcp). See
[Telegram](telegram/UPSTREAM.md) and [WhatsApp](whatsapp/UPSTREAM.md) source provenance.

README images are rendered from [`brand/`](brand/) with `brand/render.sh`. The dots artwork in them
is OpenAI's, from the [dots announcement](https://openai.com/index/introducing-dots/), and is not
covered by this repository's license. The setup center screenshots show example connection states.

MIT licensed, with imported Telegram source under Apache-2.0. An independent community project, not
an official product of OpenAI or the connected apps.
