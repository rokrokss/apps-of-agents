# Security

Report vulnerabilities privately to the repository maintainer; use GitHub private vulnerability
reporting when available. Do not post tokens, keys, or private Discord content in public issues.

This also applies to Telegram sessions, WhatsApp linked-device databases, and message/media caches.

## Trust boundary

- All 99 tools are exposed, including writes and administration. The bot's permissions and role
  hierarchy remain authoritative.
- Tunnel users and approved Claude connections share the configured bot identity. There is no
  per-user Discord OAuth or workspace tenant isolation.
- Keys are owner-only files, not encrypted keychain entries. The same OS user and administrators can
  read them. Normal command output omits their values.
- The official tunnel client connects outbound. Do not publish its admin UI or enable raw HTTP
  logging with real credentials. The Claude connector is the only listener meant to be published;
  see [below](#claude-connector).
- `logs` redacts currently saved key values. Review operational data before sharing logs, and never
  share old rotated credentials either.
- Stopping the process or deleting source does not revoke credentials. Revoke tokens and keys at
  their providers when retiring an installation.

Use a dedicated bot with the permissions needed for the servers where it should act. See
[connection boundaries](discord/README.md#storage-and-connection-boundary).

## Local setup center

`apps-of-agents ui` binds only to IPv4 loopback. An unpredictable per-process token in the printed
URL fragment authorizes API reads and writes; the browser removes it from the URL and keeps it in
tab session storage for refreshes. Restarting the UI invalidates old links. Do not share the link or
forward/publish the listener. Host and Origin checks, bearer authentication, and a restrictive
content security policy protect the management API from other websites. No request bodies are
logged.

Discord tokens, tunnel keys, and Telegram API hashes go directly to the local service and owner-only
credential files. They are never returned in status, job results, or errors, and are not persisted
in browser storage. Public status exposes only configuration and tunnel health, not raw client
output or log paths. Telegram two-step passwords are sent through the active login child's stdin and
are not persisted, returned, or placed in arguments, environment variables, or browser storage. QR
payloads travel through a private child pipe and are kept only in memory. The API serves a QR image
only for the current authenticated login job and version; expiry, cancellation, or completion
invalidates it. Setup and login share the CLI's per-app session lock. Closing the UI server cancels
pending logins and terminates their child processes, while established MCP tunnels keep running.

## Claude connector

Using apps from Claude publishes the connector through a public HTTPS address the owner sets up
(Tailscale Funnel or a reverse proxy); apps of agents never turns Funnel on. The public listener
binds to IPv4 loopback and serves only OAuth metadata, the sign-in page, token and revocation
endpoints, and `/<app>/mcp`. Approvals, status and connection management are on a second loopback
listener authorized by a random per-process token in the owner-only `connector/process.json`; they
are never reachable through the public address. The setup center reaches them from this computer
only.

- Only Claude's client is accepted: its client ID metadata document
  (`https://claude.ai/oauth/mcp-oauth-client-metadata`), fetched without following redirects, and a
  redirect URI on `https://claude.ai`. There is no dynamic client registration.
- Every sign-in waits for the owner to approve its code in the setup center or CLI. The consent page
  only shows the code; finishing a sign-in also requires the browser's same-origin form post and a
  `__Host-` cookie bound to that sign-in. Approvals expire after 10 minutes, with at most 20
  waiting.
- Authorization codes need PKCE S256 and last 2 minutes. Access tokens last 30 minutes and are bound
  to one app's URL. Refresh tokens rotate, and reusing one revokes the whole connection. Connections
  expire after 30 days. Tokens are stored only as SHA-256 digests in `connector/state.json` (0600).
- There is one scope: an approved connection can call every tool of that app, like a tunnel.
  Disconnect it with `claude disconnect` or in the setup center.
- Approve only a code you just saw in your own Claude window. Anyone who learns the public address
  can start a sign-in, but cannot finish it without your approval.

The connector runs each served app's MCP process; an app's tunnel then relays to it over the
internal listener with the same per-process token. Stopping the connector ends Claude's access until
it starts again; revoke connections you no longer want.

## Personal messaging integrations

Telegram and WhatsApp operate as the configured personal account. Their tunnel is an account-level
capability; each caller with access shares that identity. Login is performed through the local setup
center or CLI, separately from the tunnel. Sessions and account state persist after stop and are
revoked through the provider's device/session settings, not by stopping this CLI.

MCP source is maintained in this repository; locked libraries and compiled bridges are installed
into private runtime directories. Child processes receive explicit account settings and a limited OS
environment, excluding unrelated credentials, alternate transports and webhook destinations. Files
to upload are confined to each app's `files/` directory. WhatsApp's bridge uses a generated bearer
token and a loopback listener; its raw stdout never reaches MCP stdout. Server logs and local
databases can still contain private conversation content.

## Reddit integration

The Reddit side runs on Reddit's servers as a Devvit app installed in one subreddit. Its Discord bot
token and inbox webhook URL are Devvit secrets stored by Reddit; only the agent bot's token and the
tunnel key are on this computer. The Discord channels are the boundary: the bridge acts only on
requests from the configured agent bot, the MCP trusts statuses only from the bridge bot and
activity only from webhook messages, and the bridge disables mentions on everything it sends. Anyone
who can post as the agent bot can ask the bridge to post, so keep both channels private and approval
manual unless you accept that.

Reddit content copied to the inbox channel is deleted when it is deleted or removed on Reddit, and
after 30 days in any case. The MCP stores no posts or comments locally. For MCP Events, the tunnel's
server keeps `reddit/events.json` (mode 0600) in the private data directory: each subscription's
callback URL and signing secret, and an event inbox with draft refs, states, titles, links and
rejection notes. Events are sent over HTTPS only to OpenAI's callback host,
`connectors.api.openai.com`, without following redirects. Content an agent has already read cannot
be recalled from wherever it went. Using the bridge is subject to Reddit's terms and policies for
apps.
