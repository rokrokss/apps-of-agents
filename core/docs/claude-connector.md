# Claude and Claude Duet

Claude reaches apps of agents through **custom connectors**. One connector process on your computer
serves every app you choose at its own URL, `https://<your public address>/<app>/mcp`. Claude signs
in with OAuth, and you approve each sign-in on your computer. Claude Duet uses the connectors on
your Claude account, so it needs nothing more.

Unlike the OpenAI tunnel, which only connects outbound, Claude connects from Anthropic's cloud. The
connector therefore needs a **public HTTPS address** that forwards to it: Tailscale Funnel, or an
HTTPS reverse proxy you already run. Only the connector is published that way. The setup center,
approvals and connection management stay on this computer.

```mermaid
flowchart LR
    Claude[Claude · Claude Duet] -->|HTTPS + OAuth| Public[Your public address<br/>Funnel or reverse proxy]
    Public --> Connector[Connector · 127.0.0.1:3220]
    Connector -->|Private stdio| Apps[Discord · Telegram · WhatsApp · Reddit MCP]
    Owner[You: setup center or CLI] -->|Approve codes| Connector
    Tunnel[tunnel-client, optional] -->|Relay| Connector
```

## Set it up

1. Set up each app as usual. To use an app only from Claude, leave the OpenAI tunnel ID blank (the
   setup center's tunnel step says so, or omit `--tunnel-id`). An app that already has a tunnel
   keeps it; see [with an OpenAI tunnel too](#with-an-openai-tunnel-too).
2. Choose the public address and the apps Claude may use. In the setup center, open **Claude**. In a
   terminal:

   ```sh
   pnpm apps-of-agents claude setup --tailscale --apps discord,telegram
   # or: --public-url https://mcp.example.com
   ```

   `--tailscale` only reads this computer's Tailscale name. The connector listens on
   `127.0.0.1:3220`; change it with `--port`.

3. Make the public address forward to the connector. With Tailscale, turn on Funnel yourself:

   ```sh
   tailscale funnel --bg 3220
   ```

   A reverse proxy must forward the whole origin to `127.0.0.1:3220` unchanged, keeping the original
   `Host`. Serve nothing else on that origin: OAuth discovery lives at its root.

4. Start the connector. It keeps running in the background after the command exits.

   ```sh
   pnpm apps-of-agents claude start
   pnpm apps-of-agents claude status
   ```

## Add each app to Claude

1. In claude.ai, open **Plugins → Add → Add custom connector**.
2. Paste the app's URL from `claude status` or the setup center as the **Server URL**, including the
   trailing `/mcp`. Keep OAuth with **Claude's OAuth client (CIMD)**, then choose **Add**.
3. Claude opens a sign-in page that shows a code such as `7F3A-91C2`. Check that the same code is
   waiting in the setup center's Claude section, or in `claude status`, and approve it there:

   ```sh
   pnpm apps-of-agents claude approve 7F3A-91C2
   ```

   The sign-in page continues on its own. A code expires after 10 minutes.

Add one connector per app. A connector added on claude.ai is also available in Claude Desktop, the
mobile apps and Claude Duet on the same account. Approving a connection gives Claude **every tool of
that app**, including sending messages, the same as an OpenAI tunnel does.

Claude asks you to sign in again after 30 days. Claude Duet works in the background, so keep this
computer awake, the connector running and the public address on.

## Manage it

```sh
pnpm apps-of-agents claude status        # address, each app, codes waiting
pnpm apps-of-agents claude connections   # who is connected and when each last called a tool
pnpm apps-of-agents claude disconnect <id>
pnpm apps-of-agents claude deny <code>
pnpm apps-of-agents claude logs --follow
pnpm apps-of-agents claude restart
pnpm apps-of-agents claude stop
```

The setup center shows the same: start and stop, the URLs to copy, codes to approve or deny, and
connections to disconnect. Stop the connector before changing its settings, and before changing the
settings of or signing in to an app it serves: the connector runs that app's MCP process and holds
its account session. **After a reboot, run `claude start` again**; there is no boot service.

Changing the public address or removing an app ends the connections that used it. They are listed
with “address changed, reconnect”; connect again from Claude.

## With an OpenAI tunnel too

An app can be used from ChatGPT and Claude at the same time. Each app may run only one MCP process
(a Telegram session cannot run twice, and Reddit's event inbox has one writer), so for an app Claude
uses, the connector runs it, and the app's tunnel relays to the connector instead of starting its
own copy. Tunnel-only apps are unchanged.

- Start the connector before such a tunnel. If you stop the connector, restart those tunnels after
  starting it again; `claude stop` lists them.
- Stop an app's tunnel before adding it to or removing it from the connector.
- Reddit's MCP Event, `reddit.draft.finished`, is delivered to OpenAI only. Claude gets the seven
  tools.

## What is exposed

The public address serves only the connector:

| Path                                              | Purpose                                              |
| ------------------------------------------------- | ---------------------------------------------------- |
| `/.well-known/oauth-protected-resource/<app>/mcp` | Which authorization server protects an app           |
| `/.well-known/oauth-authorization-server`         | OAuth metadata                                       |
| `/authorize`, `/authorize/status`                 | The sign-in page that shows the code; no approval    |
| `/token`, `/revoke`                               | Token exchange, refresh and revocation               |
| `/<app>/mcp`                                      | MCP over HTTP, for a valid access token for that app |

Approval, status and connection management use a second listener on a random loopback port,
authorized by a random token in the private `connector/process.json`. Neither is reachable through
the public address.

- Only Claude's client is accepted: client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`,
  fetched as a client ID metadata document, and its `https://claude.ai` redirect. There is no
  dynamic client registration.
- Authorization codes require PKCE (S256) and last 2 minutes. Access tokens last 30 minutes and are
  bound to one app's URL. Refresh tokens rotate; reusing an old one ends the connection. A
  connection lasts 30 days.
- Tokens are stored only as SHA-256 digests in `connector/state.json` (mode 0600).
- Anyone who finds the address can only start a sign-in that waits for you. Approve only a code you
  just saw in your own Claude window. At most 20 sign-ins can wait at once.

The connector's files are in `connector/` in the private data directory: `config.json`,
`state.json`, `process.json` and `connector.log`.

## Status

The connector, its OAuth flow and MCP over HTTP were tested on this computer with a client that
behaves like Claude, including fetching Claude's real client metadata document, MCP 2026-07-28 and
older protocol versions, and a tunnel relaying through the connector. Connecting from claude.ai and
using the tools from Claude Duet have not been verified in this repository. Tool progress
notifications are not passed on to Claude.
