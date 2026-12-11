import { spawn } from "node:child_process";
import { open, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  connectorPaths,
  loadConnectorConfig,
  privateDirectory,
  processAlive,
  readConnectorProcess,
  readOptional,
  tunnelEnvironment,
  type ConnectorConfig,
  type ConnectorProcess,
} from "@apps-of-agents/runtime";

// The owner's side of the connector: start and stop its background process, and reach its
// private listener for status, approvals and connections.

export interface ConnectorAppStatus {
  id: string;
  name: string;
  state: string;
  error?: string;
  url: string;
  tunnelSessions: number;
}
export interface PendingApproval {
  id: string;
  code: string;
  app: string;
  appName: string;
  client: string;
  clientId: string;
  redirectOrigin: string;
  expires: string;
}
export interface Connection {
  id: string;
  app: string;
  client: string;
  created: string;
  expires: string;
  lastToolAt?: string;
  current: boolean;
}
export interface ConnectorStatus {
  configured: boolean;
  running: boolean;
  publicUrl?: string;
  port?: number;
  apps: ConnectorAppStatus[];
  pending: PendingApproval[];
  connections: number;
  logPath: string;
}

async function call<T>(home: string, method: string, path: string, input?: unknown): Promise<T> {
  const connector = await readConnectorProcess(home);
  if (!connector)
    throw new Error("The Claude connector is not running. Run apps-of-agents claude start.");
  const response = await fetch(`http://127.0.0.1:${connector.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${connector.token}`,
      ...(input === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(10_000),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok)
    throw new Error(result.error ?? `Connector request failed (HTTP ${response.status}).`);
  return result;
}

/**
 * The running connector, confirmed by its own listener. After a crash or reboot process.json can
 * outlive it and its pid can belong to another program, so only a listener that answers with that
 * pid counts. Stale files are removed; nothing is ever signalled on the file's word alone.
 */
async function liveConnector(home: string): Promise<ConnectorProcess | undefined> {
  const connector = await readConnectorProcess(home);
  if (!connector) return undefined;
  let pid: unknown;
  try {
    const response = await fetch(`http://127.0.0.1:${connector.port}/status`, {
      headers: { Authorization: `Bearer ${connector.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    pid = response.ok ? ((await response.json()) as { pid?: unknown }).pid : undefined;
  } catch (error) {
    // Listening but busy is still the connector; only a refused connection means it is gone.
    if ((error as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED")
      throw new Error("The Claude connector is not responding. See apps-of-agents claude logs.");
  }
  if (pid === connector.pid) return connector;
  await rm(connectorPaths(home).process, { force: true });
  return undefined;
}

/** URLs to add to Claude before the connector runs, from the saved settings. */
export function connectorUrls(config: ConnectorConfig) {
  return config.apps.map((app) => ({ app, url: `${config.publicUrl}/${app}/mcp` }));
}

export async function connectorStatus(home: string): Promise<ConnectorStatus> {
  const paths = connectorPaths(home);
  const config = await loadConnectorConfig(home);
  const stopped = {
    configured: Boolean(config),
    running: false,
    ...(config ? { publicUrl: config.publicUrl, port: config.port } : {}),
    apps: (config?.apps ?? []).map((app) => ({
      id: app,
      name: app,
      state: "stopped",
      url: `${config!.publicUrl}/${app}/mcp`,
      tunnelSessions: 0,
    })),
    pending: [],
    connections: 0,
    logPath: paths.log,
  };
  if (!(await liveConnector(home))) return stopped;
  const live = await call<Omit<ConnectorStatus, "configured" | "logPath">>(home, "GET", "/status");
  return { ...live, configured: true, logPath: paths.log };
}

export const listConnections = (home: string) => call<Connection[]>(home, "GET", "/connections");
export const decideApproval = (home: string, id: string, decision: "approve" | "deny") =>
  call<{ id: string; status: string }>(home, "POST", `/approvals/${id}`, { decision });
export const disconnect = (home: string, id: string) =>
  call<{ id: string; disconnected: boolean }>(home, "DELETE", `/connections/${id}`);

/** Approve or deny by the code Claude's consent page shows. */
export async function decideByCode(home: string, code: string, decision: "approve" | "deny") {
  const wanted = code.replace(/[^a-z0-9]/gi, "").toUpperCase();
  const { pending } = await connectorStatus(home);
  const match = pending.find((item) => item.code.replace("-", "") === wanted);
  if (!match)
    throw new Error(
      `No pending request has code ${code}. Pending: ${pending.map((item) => item.code).join(", ") || "none"}.`,
    );
  await decideApproval(home, match.id, decision);
  return match;
}

/** Start the connector in the background; it keeps running after this command exits. */
export async function startConnector(home: string, entry: string): Promise<ConnectorStatus> {
  const config = await loadConnectorConfig(home);
  if (!config) throw new Error("Set up the Claude connector first: apps-of-agents claude setup");
  if (await liveConnector(home)) return connectorStatus(home);
  const paths = connectorPaths(home);
  await privateDirectory(paths.directory);
  await rm(paths.process, { force: true });
  const log = await open(paths.log, "a", 0o600);
  let exited: number | null | undefined;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [entry, home], {
      cwd: paths.directory,
      env: tunnelEnvironment(home),
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    child.once("exit", (code) => (exited = code));
    child.unref();
  } finally {
    await log.close();
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (exited !== undefined) break;
    if (await readConnectorProcess(home)) return connectorStatus(home);
    await delay(200);
  }
  // A connector that never came up is stopped here, while it is still known to be ours.
  if (exited === undefined) child.kill("SIGTERM");
  const tail = ((await readOptional(paths.log)) ?? "").trim().split("\n").slice(-5).join("\n");
  throw new Error(
    `The Claude connector did not start${tail ? `:\n${tail}` : "."}\nSee apps-of-agents claude logs.`,
  );
}

export async function stopConnector(home: string): Promise<ConnectorStatus> {
  const live = await liveConnector(home);
  if (live) {
    process.kill(live.pid, "SIGTERM");
    const deadline = Date.now() + 15_000;
    while (processAlive(live.pid) && Date.now() < deadline) await delay(200);
    if (processAlive(live.pid)) process.kill(live.pid, "SIGKILL");
  }
  await rm(connectorPaths(home).process, { force: true });
  return connectorStatus(home);
}
