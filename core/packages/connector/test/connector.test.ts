import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  connectorPaths,
  privateDirectory,
  privateWrite,
  quoteCommand,
  relayEntry,
  requireConnectorIdle,
  TunnelRuntime,
  type ConnectorConfig,
} from "@apps-of-agents/runtime";
import { createServer, type AddressInfo } from "node:net";
import {
  connectorStatus,
  decideByCode,
  disconnect,
  listConnections,
  startGateway,
  stopConnector,
  type FetchDocument,
} from "../src/index.js";

// Claude's side of the flow is played here; the app is the offline MCP fixture.
const PUBLIC = "https://connector.example.test";
const HOST = new URL(PUBLIC).host;
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const RESOURCE = `${PUBLIC}/discord/mcp`;
const claudeDocument = {
  client_id: CLAUDE,
  client_name: "Claude",
  redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const fixtures = new URL("../../../test/fixtures/", import.meta.url);
const appFixture = fileURLToPath(new URL("python-mcp.mjs", fixtures));

async function gateway(t: TestContext, fetchDocument?: FetchDocument) {
  const home = await mkdtemp(join(tmpdir(), "apps-of-agents connector ' "));
  let server: Awaited<ReturnType<typeof startGateway>> | undefined;
  // The gateway stops its app before the home it runs in is removed.
  t.after(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });
  const binary = join(home, "tunnel-client");
  await copyFile(new URL("tunnel-client.mjs", fixtures), binary);
  await chmod(binary, 0o700);
  // Like the FastMCP apps, the fixture offers more than tools to its tunnel.
  await writeFile(
    join(home, "mcp-fixture.json"),
    JSON.stringify({
      name: "fixture-server",
      capabilities: { tools: {}, prompts: {}, resources: {} },
    }),
  );
  const config: ConnectorConfig = { version: 1, publicUrl: PUBLIC, port: 3220, apps: ["discord"] };
  const paths = connectorPaths(home);
  await privateDirectory(paths.directory);
  await privateWrite(paths.config, JSON.stringify(config));
  const documents: string[] = [];
  server = await startGateway({
    home,
    config,
    apps: [
      {
        id: "discord",
        name: "Discord",
        command: process.execPath,
        args: [appFixture],
        env: {},
        cwd: home,
      },
    ],
    fetchDocument:
      fetchDocument ??
      (async (url) => {
        documents.push(url);
        return { status: 200, body: JSON.stringify(claudeDocument) };
      }),
    publicPort: 0,
  });
  const started = server;
  const base = `http://127.0.0.1:${started.publicPort}`;
  // The public address's proxy keeps the original Host; Node's fetch cannot set it.
  const raw = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: started.publicPort,
            method,
            path,
            headers: { Host: HOST, ...headers },
          },
          (response) => {
            let data = "";
            response.on("data", (chunk) => (data += chunk));
            response.on("end", () =>
              resolve({ status: response.statusCode!, headers: response.headers, body: data }),
            );
          },
        );
        request.on("error", reject);
        request.end(body);
      },
    );
  return { home, binary, server: started, base, raw, documents };
}

function authorizeQuery(overrides: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
    scope: "mcp",
    state: "state-1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...overrides,
  });
  return { verifier, query };
}

/** Open the consent page as Claude's browser would; return what the page hands it. */
async function consent(raw: Awaited<ReturnType<typeof gateway>>["raw"], query: URLSearchParams) {
  const page = await raw("GET", `/authorize?${query}`);
  assert.equal(page.status, 200, page.body);
  const ticket = /name="ticket" value="([^"]+)"/.exec(page.body)![1]!;
  const cookie = String((page.headers["set-cookie"] as string[])[0]).split(";")[0]!;
  const code = /class="code">([^<]+)</.exec(page.body)![1]!;
  const form = {
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: PUBLIC,
    Cookie: cookie,
  };
  return { page, ticket, code, form };
}

const formBody = (values: Record<string, string>) => new URLSearchParams(values).toString();
const tokenHeaders = { "Content-Type": "application/x-www-form-urlencoded" };

async function signIn(context: Awaited<ReturnType<typeof gateway>>) {
  const { raw, home } = context;
  const { verifier, query } = authorizeQuery();
  const { ticket, code, form } = await consent(raw, query);
  await decideByCode(home, code, "approve");
  const finished = await raw("POST", "/authorize", form, formBody({ ticket }));
  const location = new URL(String(finished.headers.location));
  const token = await raw(
    "POST",
    "/token",
    tokenHeaders,
    formBody({
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: CLAUDE,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  );
  assert.equal(token.status, 200, token.body);
  return JSON.parse(token.body) as { access_token: string; refresh_token: string };
}

test("Claude signs in only after the owner approves its code, then uses MCP over HTTP", async (t) => {
  const context = await gateway(t);
  const { raw, base, home, documents } = context;

  const anonymous = await raw("POST", "/discord/mcp", { "Content-Type": "application/json" }, "{}");
  assert.equal(anonymous.status, 401);
  assert.match(
    String(anonymous.headers["www-authenticate"]),
    new RegExp(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/discord/mcp"`),
  );
  const resource = JSON.parse(
    (await raw("GET", "/.well-known/oauth-protected-resource/discord/mcp")).body,
  );
  assert.equal(resource.resource, RESOURCE);
  assert.deepEqual(resource.authorization_servers, [PUBLIC]);
  const metadata = JSON.parse((await raw("GET", "/.well-known/oauth-authorization-server")).body);
  assert.equal(metadata.issuer, PUBLIC);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal(metadata.registration_endpoint, undefined);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);

  const { verifier, query } = authorizeQuery();
  const { page, ticket, code, form } = await consent(raw, query);
  assert.deepEqual(documents, [CLAUDE]);
  assert.match(
    String(page.headers["content-security-policy"]),
    /form-action 'self' https:\/\/claude\.ai/,
  );
  assert.doesNotMatch(page.body, /Approve<\/button>/, "the public page cannot approve");

  // Nothing continues until the owner approves on this computer.
  assert.equal((await raw("POST", "/authorize", form, formBody({ ticket }))).status, 403);
  const waiting = await connectorStatus(home);
  assert.deepEqual(
    waiting.pending.map((item) => [item.code, item.app, item.client]),
    [[code, "discord", "Claude"]],
  );
  await assert.rejects(decideByCode(home, "0000-0000", "approve"), /No pending request/);
  await decideByCode(home, code.toLowerCase().replace("-", ""), "approve");
  assert.equal(
    JSON.parse((await raw("POST", "/authorize/status", form, formBody({ ticket }))).body).status,
    "approved",
  );
  // Another browser (no cookie) or another site (other Origin) cannot finish it.
  assert.equal(
    (await raw("POST", "/authorize", { ...form, Cookie: "" }, formBody({ ticket }))).status,
    403,
  );
  assert.equal(
    (
      await raw(
        "POST",
        "/authorize",
        { ...form, Origin: "https://evil.test" },
        formBody({ ticket }),
      )
    ).status,
    403,
  );
  const finished = await raw("POST", "/authorize", form, formBody({ ticket }));
  assert.equal(finished.status, 303);
  const location = new URL(String(finished.headers.location));
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("state"), "state-1");
  assert.equal(location.searchParams.get("iss"), PUBLIC);

  const exchange = (verifierValue: string) =>
    raw(
      "POST",
      "/token",
      tokenHeaders,
      formBody({
        grant_type: "authorization_code",
        code: location.searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id: CLAUDE,
        code_verifier: verifierValue,
        resource: RESOURCE,
      }),
    );
  const token = await exchange(verifier);
  assert.equal(token.status, 200, token.body);
  const tokens = JSON.parse(token.body);
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 1800);
  assert.equal(tokens.scope, "mcp");
  assert.equal((await exchange(verifier)).status, 400, "a code works once");

  const client = new Client({ name: "claude-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/discord/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  assert.equal(client.getServerVersion()?.name, "fixture-server");
  assert.deepEqual(client.getServerCapabilities(), { tools: {} });
  assert.deepEqual(
    (await client.listTools()).tools.map((tool) => tool.name),
    ["fixture_echo"],
  );
  const called = await client.callTool({ name: "fixture_echo", arguments: { value: "hi" } });
  assert.equal(JSON.parse((called.content as { text: string }[])[0]!.text).value, "hi");
  await client.close();

  // MCP 2026-07-28 requests get the modern envelope; unknown versions are refused.
  const rpc = (method: string, version?: string) =>
    raw(
      "POST",
      "/discord/mcp",
      { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method,
        params: version ? { _meta: { "io.modelcontextprotocol/protocolVersion": version } } : {},
      }),
    ).then((response) => JSON.parse(response.body));
  const discover = await rpc("server/discover", "2026-07-28");
  assert.equal(discover.result.resultType, "complete");
  assert.deepEqual(discover.result.supportedVersions, ["2026-07-28"]);
  const modern = await rpc("tools/list", "2026-07-28");
  assert.equal(modern.result.tools[0].name, "fixture_echo");
  assert.equal(modern.result._meta["io.modelcontextprotocol/serverInfo"].name, "fixture-server");
  assert.equal(typeof modern.result.ttlMs, "number");
  assert.equal((await rpc("tools/list", "2025-06-18")).result.resultType, undefined);
  assert.equal((await rpc("tools/list", "1999-01-01")).error.code, -32022);
  assert.equal((await rpc("resources/list")).error.code, -32601);

  const [connection] = await listConnections(home);
  assert.equal(connection?.app, "discord");
  assert.equal(connection?.client, "Claude");
  assert.equal(connection?.current, true);
  assert.ok(connection?.lastToolAt, "a tool call is recorded");

  // Refresh tokens rotate; replaying an old one ends the whole connection.
  const refresh = (value: string) =>
    raw(
      "POST",
      "/token",
      tokenHeaders,
      formBody({ grant_type: "refresh_token", refresh_token: value, client_id: CLAUDE }),
    );
  const rotated = await refresh(tokens.refresh_token);
  assert.equal(rotated.status, 200, rotated.body);
  const next = JSON.parse(rotated.body);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  const after = await raw(
    "POST",
    "/discord/mcp",
    { Authorization: `Bearer ${next.access_token}`, "Content-Type": "application/json" },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  );
  assert.equal(after.status, 401);
  assert.deepEqual(await listConnections(home), []);
  const state = await readFile(connectorPaths(home).state, "utf8");
  assert.ok(!state.includes(next.access_token) && !state.includes(next.refresh_token));
});

test("only Claude's client, redirect and public address can start a sign-in", async (t) => {
  const context = await gateway(t);
  const { raw } = context;
  const status = async (overrides: Record<string, string>, headers?: Record<string, string>) =>
    (await raw("GET", `/authorize?${authorizeQuery(overrides).query}`, headers)).status;
  assert.equal(await status({ client_id: "https://evil.test/client.json" }), 401);
  assert.equal(await status({ redirect_uri: "https://evil.test/callback" }), 400);
  assert.equal(await status({ resource: `${PUBLIC}/telegram/mcp` }), 400);
  assert.equal(await status({ scope: "mcp admin" }), 400);
  assert.equal(await status({ code_challenge_method: "plain" }), 400);
  assert.equal(await status({}, { Host: "127.0.0.1" }), 403, "only through the public address");
  const page = await raw("GET", `/authorize?${authorizeQuery({ client_id: "x" }).query}`);
  assert.match(String(page.headers["content-type"]), /text\/html/);

  // A denied code returns Claude an error, not a code.
  const { ticket, code, form } = await consent(raw, authorizeQuery().query);
  await decideByCode(context.home, code, "deny");
  const denied = await raw("POST", "/authorize", form, formBody({ ticket }));
  const location = new URL(String(denied.headers.location));
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("code"), null);

  // A token request must come from the same client with the PKCE verifier.
  const { verifier, query } = authorizeQuery();
  const second = await consent(raw, query);
  await decideByCode(context.home, second.code, "approve");
  const done = new URL(
    String(
      (await raw("POST", "/authorize", second.form, formBody({ ticket: second.ticket }))).headers
        .location,
    ),
  );
  const exchange = await raw(
    "POST",
    "/token",
    tokenHeaders,
    formBody({
      grant_type: "authorization_code",
      code: done.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: CLAUDE,
      code_verifier: verifier.replace(/.$/, verifier.endsWith("A") ? "B" : "A"),
    }),
  );
  assert.equal(exchange.status, 400);
});

test("a client document that cannot be fetched or names other redirects is refused", async (t) => {
  for (const fetchDocument of [
    async () => {
      throw new Error("offline");
    },
    async () => ({ status: 302, body: "" }),
    async () => ({
      status: 200,
      body: JSON.stringify({ ...claudeDocument, redirect_uris: ["https://evil.test/callback"] }),
    }),
  ] satisfies FetchDocument[]) {
    const { raw } = await gateway(t, fetchDocument);
    const page = await raw("GET", `/authorize?${authorizeQuery().query}`);
    assert.equal(page.status, 401);
  }
});

test("a tunnel relays to the connector's app process instead of starting its own", async (t) => {
  const context = await gateway(t);
  const { home, binary, server } = context;
  const runtime = new TunnelRuntime({
    binary,
    home,
    app: "discord",
    tunnelId: "tunnel_test",
    keyFile: join(home, "key"),
    command: [process.execPath, "app-entry.js"],
  });
  await runtime.start();
  const calls = (await readFile(join(home, "tunnel-state", "calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[] });
  const connect = calls.find((call) => call.args[1] === "connect")!;
  assert.equal(
    connect.args[connect.args.indexOf("--mcp-command") + 1],
    quoteCommand([process.execPath, relayEntry(), home, "discord"]),
  );
  await assert.rejects(requireConnectorIdle(home, "discord", "Discord"), /claude stop/);

  // The relay that command starts speaks stdio MCP through the connector's one app process.
  const ready = Date.now() + 10_000;
  while ((await connectorStatus(home)).apps[0]?.state !== "ready" && Date.now() < ready)
    await new Promise((resolve) => setTimeout(resolve, 50));
  const pid = await readFile(join(home, "mcp-pid"), "utf8");
  const relay = spawn(process.execPath, [relayEntry(), home, "discord"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
  const ask = async (message: Record<string, unknown>) => {
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    if (!("id" in message)) return undefined;
    return JSON.parse((await lines.next()).value as string) as Record<string, any>;
  };
  const init = await ask({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    },
  });
  assert.equal(init!.result.serverInfo.name, "fixture-server");
  assert.equal(init!.result.protocolVersion, "2025-06-18");
  assert.deepEqual(Object.keys(init!.result.capabilities).sort(), [
    "prompts",
    "resources",
    "tools",
  ]);
  await ask({ method: "notifications/initialized" });
  const tools = await ask({ id: 2, method: "tools/list", params: {} });
  assert.equal(tools!.result.tools[0].name, "fixture_echo");
  const call = await ask({
    id: 3,
    method: "tools/call",
    params: { name: "fixture_echo", arguments: { value: "relayed" } },
  });
  assert.equal(JSON.parse(call!.result.content[0].text).value, "relayed");
  assert.equal((await connectorStatus(home)).apps[0]?.tunnelSessions, 1);
  assert.equal(await readFile(join(home, "mcp-pid"), "utf8"), pid, "no second app process");
  relay.stdin.end();
  const [code] = await new Promise<[number | null]>((resolve) =>
    relay.once("exit", (exit) => resolve([exit])),
  );
  assert.equal(code, 0);

  // Without the connector, the tunnel cannot start a second copy of the app.
  await server.close();
  await runtime.stop();
  await assert.rejects(runtime.start(), /claude start/);
  await requireConnectorIdle(home, "discord", "Discord");
});

test("disconnecting a connection ends its tokens", async (t) => {
  const context = await gateway(t);
  const tokens = await signIn(context);
  const [connection] = await listConnections(context.home);
  await disconnect(context.home, connection!.id);
  const response = await context.raw(
    "POST",
    "/discord/mcp",
    { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  );
  assert.equal(response.status, 401);
});

test("files a crash or reboot left behind never get another program signalled", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "apps-of-agents connector "));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = connectorPaths(home);
  await privateDirectory(paths.directory);
  await privateWrite(
    paths.config,
    JSON.stringify({ version: 1, publicUrl: PUBLIC, port: 3220, apps: ["discord"] }),
  );
  // The old pid now belongs to a live program (this test), and nothing listens on the port.
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
  const stale = JSON.stringify({ pid: process.pid, port, token: "a".repeat(64) });
  await privateWrite(paths.process, stale);
  assert.equal((await stopConnector(home)).running, false, "this process was not signalled");
  await assert.rejects(readFile(paths.process), /ENOENT/);
  await privateWrite(paths.process, stale);
  assert.equal((await connectorStatus(home)).running, false);
  await assert.rejects(readFile(paths.process), /ENOENT/);
});
