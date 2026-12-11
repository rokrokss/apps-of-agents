import type { Duplex } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  LATEST_PROTOCOL_VERSION,
  McpError,
  ResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Notification,
} from "@modelcontextprotocol/sdk/types.js";

// One app's only MCP process, shared by Claude's HTTP requests and the app's OpenAI tunnel.
// The connector initializes the process once and answers each session's own handshake itself;
// every other request goes to the process unchanged, so a tunnel keeps MCP 2026-07-28 and
// Reddit's MCP Events. Progress notifications are not relayed.

export interface AppCommand {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}
export type AppState = "starting" | "ready" | "failed" | "stopped";

const REQUEST_TIMEOUT = 15 * 60_000;
// Telegram and WhatsApp take seconds to start; a request in that window waits this long.
const STARTUP_WAIT = 30_000;

/** An error from the app's process, with its original JSON-RPC code, message and data. */
export function rpcError(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof McpError)
    return {
      code: error.code,
      message: error.message.replace(/^MCP error -?\d+: /, ""),
      ...(error.data === undefined ? {} : { data: error.data }),
    };
  if (error instanceof Unavailable) return { code: -32603, message: error.message };
  return { code: -32603, message: "The app could not complete this request." };
}

export class Unavailable extends Error {}

export class AppRouter {
  state: AppState = "stopped";
  error?: string;
  private client?: Client;
  private startup?: Promise<void>;
  private restartTimer?: NodeJS.Timeout;
  private backoff = 2_000;
  private closed = false;
  private readonly sessions = new Set<RelaySession>();

  constructor(readonly app: AppCommand) {}

  get sessionCount(): number {
    return this.sessions.size;
  }

  start(): Promise<void> {
    return (this.startup = this.launch());
  }

  private async launch(): Promise<void> {
    if (this.closed) return;
    this.state = "starting";
    this.error = undefined;
    const client = new Client({ name: "apps-of-agents-connector", version: "0.1.0" });
    // Notifications the app sends on its own (list changes, logs) go to every tunnel session.
    client.fallbackNotificationHandler = async (notification: Notification) => {
      for (const session of this.sessions) session.send(notification);
    };
    const transport = new StdioClientTransport({
      command: this.app.command,
      args: this.app.args,
      env: this.app.env,
      cwd: this.app.cwd,
      stderr: "inherit",
    });
    transport.onclose = () => {
      if (this.client !== client) return;
      this.client = undefined;
      for (const session of this.sessions) session.close();
      if (this.closed) return;
      this.state = "failed";
      this.error ??= "The app's MCP process exited.";
      console.error(`[connector] ${this.app.id} stopped; restarting in ${this.backoff / 1000}s.`);
      this.restartTimer = setTimeout(() => void this.start(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 60_000);
    };
    this.client = client;
    try {
      await client.connect(transport, { timeout: 120_000 });
      this.state = "ready";
      this.backoff = 2_000;
      console.error(`[connector] ${this.app.id} ready.`);
    } catch (error) {
      if (this.closed) return;
      this.error = (error as Error).message;
      console.error(`[connector] ${this.app.id} did not start: ${this.error}`);
      await transport.close().catch(() => undefined);
    }
  }

  private async ready(): Promise<Client> {
    if (this.state === "starting" && this.startup)
      await Promise.race([this.startup, delay(STARTUP_WAIT, undefined, { ref: false })]);
    if (this.state !== "ready" || !this.client)
      throw new Unavailable(
        `${this.app.name} is ${this.state === "starting" ? "still starting" : "not available"}${this.error ? `: ${this.error}` : ""}. Check apps-of-agents claude status.`,
      );
    return this.client;
  }

  /** The handshake answer for a session, from the process's own initialize result. */
  async initializeResult(requested: unknown) {
    const client = await this.ready();
    const instructions = client.getInstructions();
    return {
      protocolVersion:
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION,
      capabilities: client.getServerCapabilities() ?? {},
      serverInfo: this.serverInfo(),
      ...(instructions ? { instructions } : {}),
    };
  }

  serverInfo() {
    return this.client?.getServerVersion() ?? { name: this.app.id, version: "0" };
  }

  async instructions(): Promise<string | undefined> {
    return (await this.ready()).getInstructions();
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return (await this.ready()).request({ method, params }, ResultSchema, {
      signal,
      timeout: REQUEST_TIMEOUT,
    }) as Promise<Record<string, unknown>>;
  }

  notify(method: string, params: Record<string, unknown> | undefined): void {
    void this.client?.notification({ method, params }).catch(() => undefined);
  }

  attach(stream: Duplex): RelaySession {
    const session = new RelaySession(this, stream, () => this.sessions.delete(session));
    this.sessions.add(session);
    return session;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.state = "stopped";
    clearTimeout(this.restartTimer);
    for (const session of this.sessions) session.close();
    const client = this.client;
    this.client = undefined;
    await client?.close().catch(() => undefined);
  }
}

type Message = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

/** One tunnel session: newline-delimited JSON-RPC, as tunnel-client speaks over stdio. */
export class RelaySession {
  private readonly pending = new Map<string | number, AbortController>();
  private closed = false;

  constructor(
    private readonly router: AppRouter,
    private readonly stream: Duplex,
    private readonly onClose: () => void,
  ) {
    createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
      if (line.trim()) void this.receive(line);
    });
    // The tunnel ending its side ends the session (HTTP server sockets allow half-open).
    stream.on("end", () => this.close());
    stream.on("close", () => this.close());
    stream.on("error", () => this.close());
  }

  send(message: unknown): void {
    if (!this.closed && this.stream.writable) this.stream.write(JSON.stringify(message) + "\n");
  }

  private async receive(line: string): Promise<void> {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const params =
      message.params && typeof message.params === "object" && !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : undefined;
    const { id, method } = message;
    if (typeof method !== "string") return; // Responses: the connector sends no requests here.
    if (id === undefined) {
      if (method === "notifications/cancelled") {
        const target = params?.requestId;
        if (typeof target === "string" || typeof target === "number")
          this.pending.get(target)?.abort(params?.reason);
      } else if (method !== "notifications/initialized") this.router.notify(method, params);
      return;
    }
    if (typeof id !== "string" && typeof id !== "number") {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const abort = new AbortController();
    this.pending.set(id, abort);
    try {
      const result =
        method === "initialize"
          ? await this.router.initializeResult(params?.protocolVersion)
          : await this.router.request(method, params, abort.signal);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      if (!abort.signal.aborted) this.send({ jsonrpc: "2.0", id, error: rpcError(error) });
    } finally {
      this.pending.delete(id);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const abort of this.pending.values()) abort.abort();
    this.stream.destroy();
    this.onClose();
  }
}
