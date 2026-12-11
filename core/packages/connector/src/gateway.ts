import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import type { Duplex } from "node:stream";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import {
  connectorPaths,
  privateDirectory,
  privateWrite,
  type ConnectorConfig,
} from "@apps-of-agents/runtime";
import { AuthError, OAuth, type FetchDocument } from "./oauth.js";
import { approvalScript, consentPage, errorPage, indexPage, stylesheet } from "./pages.js";
import { AppRouter, rpcError, type AppCommand } from "./router.js";
import { Store } from "./state.js";

// The connector: one public listener (behind the owner's HTTPS proxy or Tailscale Funnel) with
// OAuth and each app's MCP endpoint, and one private loopback listener for the owner's setup
// center, CLI and tunnel relays. Neither the setup center nor approvals are reachable publicly.

/** MCP 2026-07-28: stateless requests tagged with their version, discovered with server/discover. */
export const MODERN_PROTOCOL = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const COOKIE = "__Host-aoa-link";
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function body(request: IncomingMessage, limit: number): Promise<string> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, "Request too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
) {
  const html = typeof value === "string";
  response.writeHead(status, {
    "Content-Type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    ...headers,
  });
  response.end(html ? value : JSON.stringify(value));
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

export interface GatewayOptions {
  home: string;
  config: ConnectorConfig;
  apps: AppCommand[];
  /** Tests replace the client document fetch and the clock. */
  fetchDocument?: FetchDocument;
  now?: () => number;
  /** Tests listen on an ephemeral public port. */
  publicPort?: number;
}

export async function startGateway(options: GatewayOptions) {
  const { home, config } = options;
  const paths = connectorPaths(home);
  const store = await Store.open(paths.state);
  const served = options.apps.filter((app) => config.apps.includes(app.id));
  const oauth = new OAuth(
    config.publicUrl,
    served.map(({ id, name }) => ({ id, name })),
    store,
    options.fetchDocument,
    options.now,
  );
  const routers = new Map(served.map((app) => [app.id, new AppRouter(app)]));
  const publicHost = new URL(config.publicUrl).host;
  const token = randomBytes(32).toString("hex");

  // ---- Public listener ---------------------------------------------------------------

  async function mcp(app: string, request: IncomingMessage, response: ServerResponse) {
    const router = routers.get(app)!;
    const grant = oauth.principal(request.headers.authorization, app);
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return;
    }
    const reply = (status: number, message: Record<string, unknown>) =>
      send(response, status, { jsonrpc: "2.0", ...message });
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(await body(request, 4 * 1024 * 1024)) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return reply(400, { id: null, error: { code: -32700, message: "Parse error" } });
    }
    const params = message?.params ?? {};
    if (
      !message ||
      typeof message !== "object" ||
      Array.isArray(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      typeof params !== "object" ||
      Array.isArray(params) ||
      ("id" in message && typeof message.id !== "string" && typeof message.id !== "number")
    )
      return reply(400, { id: null, error: { code: -32600, message: "Invalid request" } });
    if (!("id" in message)) {
      response.writeHead(202);
      response.end();
      return;
    }
    const { _meta: meta, ...rest } = params as Record<string, unknown>;
    const header = request.headers["mcp-protocol-version"];
    const version =
      (typeof header === "string" ? header : undefined) ??
      (meta && typeof meta === "object"
        ? (meta as Record<string, unknown>)[VERSION_KEY]
        : undefined);
    const legacy = typeof version === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(version);
    if (version !== undefined && version !== MODERN_PROTOCOL && !legacy)
      return reply(200, {
        id: message.id,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: {
            supported: [MODERN_PROTOCOL, ...SUPPORTED_PROTOCOL_VERSIONS],
            requested: version,
          },
        },
      });
    try {
      let output: Record<string, unknown>;
      switch (message.method) {
        case "initialize":
          // This endpoint answers only tools, whatever else the app offers its tunnel.
          output = {
            ...(await router.initializeResult(rest.protocolVersion)),
            capabilities: { tools: {} },
          };
          break;
        case "server/discover": {
          const instructions = await router.instructions();
          output = {
            supportedVersions: [MODERN_PROTOCOL],
            capabilities: { tools: {} },
            ...(instructions ? { instructions } : {}),
          };
          break;
        }
        case "ping":
          output = {};
          break;
        case "tools/list":
          output = await router.request("tools/list", rest);
          if (!legacy) output = { ...output, ttlMs: 60_000, cacheScope: "private" };
          break;
        case "tools/call":
          output = await router.request("tools/call", rest);
          await oauth.recordUse(grant);
          break;
        default:
          return reply(200, {
            id: message.id,
            error: { code: -32601, message: `Method not available: ${message.method}` },
          });
      }
      // The initialize handshake and older versions get plain results.
      const result =
        message.method === "initialize" || legacy
          ? output
          : {
              resultType: "complete",
              ...output,
              _meta: {
                "io.modelcontextprotocol/serverInfo": router.serverInfo(),
              },
            };
      reply(200, { id: message.id, result });
    } catch (error) {
      reply(200, { id: message.id, error: rpcError(error) });
    }
  }

  async function handlePublic(request: IncomingMessage, response: ServerResponse) {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(key, value);
    const url = new URL(request.url ?? "/", config.publicUrl);
    const path = url.pathname;
    const get = request.method === "GET";
    const post = request.method === "POST";
    const resource = /^\/\.well-known\/oauth-protected-resource\/([a-z][a-z0-9-]*)\/mcp$/.exec(
      path,
    );
    const endpoint = /^\/([a-z][a-z0-9-]*)\/mcp$/.exec(path);
    if (get && path === "/") return send(response, 200, indexPage);
    if (get && path === "/assets/style.css") {
      response.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      return response.end(stylesheet);
    }
    if (get && path === "/assets/approval.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      return response.end(approvalScript);
    }
    if (get && resource && routers.has(resource[1]!))
      return send(response, 200, oauth.resourceMetadata(routers.get(resource[1]!)!.app));
    if (get && path === "/.well-known/oauth-authorization-server")
      return send(response, 200, oauth.metadata());
    if (endpoint && routers.has(endpoint[1]!)) return mcp(endpoint[1]!, request, response);
    if (get && path === "/authorize") {
      // Requests that did not come through the public address (a DNS rebinding page, say)
      // cannot start a consent.
      if (request.headers.host !== publicHost) throw new AuthError("invalid_origin", 403);
      const {
        approval,
        ticket,
        cookie: value,
        redirectOrigin,
      } = await oauth.authorize(url.searchParams);
      // Same-origin keeps Origin on the form post; the CSP lets it return only to this client.
      response.setHeader("Referrer-Policy", "same-origin");
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      );
      response.setHeader(
        "Set-Cookie",
        `${COOKIE}=${value}; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax`,
      );
      console.error(
        `[connector] ${approval.clientName} asks for ${approval.app.id}: code ${approval.code}`,
      );
      return send(response, 200, consentPage(approval, ticket, redirectOrigin));
    }
    if (post && (path === "/authorize" || path === "/authorize/status")) {
      const form = new URLSearchParams(await body(request, 16 * 1024));
      const ticket = form.get("ticket") ?? "";
      const origin = request.headers.origin;
      if (path === "/authorize/status")
        return send(response, 200, oauth.approvalStatus(ticket, cookie(request, COOKIE), origin));
      const location = oauth.finish(ticket, cookie(request, COOKIE), origin);
      response.writeHead(303, {
        Location: location,
        "Set-Cookie": `${COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
        "Content-Security-Policy": `default-src 'none'; form-action 'self' ${new URL(location).origin}; frame-ancestors 'none'; base-uri 'none'`,
      });
      return response.end();
    }
    if (post && path === "/token")
      return send(
        response,
        200,
        await oauth.token(new URLSearchParams(await body(request, 16 * 1024))),
      );
    if (post && path === "/revoke") {
      await oauth.revoke(new URLSearchParams(await body(request, 16 * 1024)));
      return send(response, 200, {});
    }
    if (get && path === "/.well-known/openid-configuration") throw new HttpError(404, "Not found.");
    throw new HttpError(404, "Not found.");
  }

  const publicServer = createServer((request, response) => {
    handlePublic(request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.end();
      // The consent page and its form post are seen in a browser; everything else is an API.
      const browser = new URL(request.url ?? "/", config.publicUrl).pathname === "/authorize";
      if (error instanceof AuthError) {
        const endpoint = /^\/([a-z][a-z0-9-]*)\/mcp$/.exec(
          new URL(request.url ?? "/", config.publicUrl).pathname,
        );
        const headers: Record<string, string> =
          error.status === 401 && endpoint
            ? { "WWW-Authenticate": oauth.challenge(endpoint[1]!) }
            : {};
        if (browser) return send(response, error.status, errorPage(error.reason), headers);
        return send(response, error.status, { error: error.reason }, headers);
      }
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      console.error(
        `[connector] ${request.method} ${request.url?.split("?")[0]} failed: ${(error as Error).message}`,
      );
      send(response, 500, { error: "server_error" });
    });
  });
  // Tool calls may run for minutes; the proxy in front sets its own limits.
  publicServer.requestTimeout = 16 * 60_000;
  publicServer.headersTimeout = 20_000;

  // ---- Private listener --------------------------------------------------------------

  let internalPort = 0;
  function authorized(request: IncomingMessage): boolean {
    const supplied = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    return (
      request.headers.host === `127.0.0.1:${internalPort}` &&
      !request.headers.origin &&
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected)
    );
  }

  function status() {
    return {
      running: true,
      pid: process.pid,
      publicUrl: config.publicUrl,
      port: config.port,
      apps: [...routers.values()].map((router) => ({
        id: router.app.id,
        name: router.app.name,
        state: router.state,
        ...(router.error ? { error: router.error } : {}),
        url: oauth.resource(router.app.id),
        tunnelSessions: router.sessionCount,
      })),
      pending: oauth.pending(),
      connections: oauth.connections().length,
    };
  }

  async function handleInternal(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    if (!authorized(request)) throw new HttpError(401, "Unauthorized.");
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const approval = /^\/approvals\/([a-f0-9]{16})$/.exec(path);
    const connection = /^\/connections\/([a-f0-9]{12,48})$/.exec(path);
    if (request.method === "GET" && path === "/status") return send(response, 200, status());
    if (request.method === "GET" && path === "/connections")
      return send(response, 200, oauth.connections());
    if (request.method === "POST" && approval) {
      const input = JSON.parse(await body(request, 1024)) as { decision?: unknown };
      if (input.decision !== "approve" && input.decision !== "deny")
        throw new HttpError(400, "Decision must be approve or deny.");
      const result = oauth.decide(approval[1]!, input.decision);
      console.error(`[connector] owner chose ${input.decision} for request ${approval[1]}.`);
      return send(response, 200, result);
    }
    if (request.method === "DELETE" && connection)
      return send(response, 200, await oauth.disconnect(connection[1]!));
    throw new HttpError(404, "Not found.");
  }

  const internalServer = createServer((request, response) => {
    handleInternal(request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.end();
      if (error instanceof AuthError) return send(response, error.status, { error: error.reason });
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      send(response, 400, { error: (error as Error).message });
    });
  });
  // A tunnel relay: the rest of the connection is the tunnel's stdio MCP session.
  internalServer.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const app = /^\/relay\/([a-z][a-z0-9-]*)$/.exec(request.url ?? "")?.[1];
    const router = app ? routers.get(app) : undefined;
    if (!authorized(request) || request.headers.upgrade !== "apps-of-agents-relay" || !router) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: apps-of-agents-relay\r\n\r\n",
    );
    if (head.length) socket.unshift(head);
    router.attach(socket);
  });

  const listen = (server: Server, port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });

  const publicPort = await listen(publicServer, options.publicPort ?? config.port);
  internalPort = await listen(internalServer, 0);
  await privateDirectory(paths.directory);
  await privateWrite(
    paths.process,
    JSON.stringify({ pid: process.pid, port: internalPort, token }) + "\n",
  );
  // Apps start after the listeners: a slow sign-in does not hold up status or approvals.
  for (const router of routers.values()) void router.start();

  let closing: Promise<void> | undefined;
  return {
    publicPort,
    internalPort,
    token,
    oauth,
    routers,
    close() {
      return (closing ??= (async () => {
        publicServer.close();
        internalServer.close();
        publicServer.closeAllConnections();
        internalServer.closeAllConnections();
        await Promise.all([...routers.values()].map((router) => router.close()));
        await rm(paths.process, { force: true });
      })());
    },
  };
}
