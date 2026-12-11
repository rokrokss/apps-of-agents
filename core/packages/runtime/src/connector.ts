import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOptional } from "./storage.js";

// Files the Claude connector shares with the tunnels it relays for. The connector package owns
// them; this low-level package only reads them, so a tunnel can find the connector.

export interface ConnectorConfig {
  version: 1;
  /** The public HTTPS origin (a Tailscale Funnel or reverse proxy) that reaches `port`. */
  publicUrl: string;
  /** Loopback port of the public listener. */
  port: number;
  /** Apps served to Claude. The connector owns each one's only MCP process. */
  apps: string[];
}

/** The running connector's private listener, written once it listens. */
export interface ConnectorProcess {
  pid: number;
  port: number;
  token: string;
}

export function connectorDirectory(home: string): string {
  return join(home, "connector");
}

export function connectorPaths(home: string) {
  const directory = connectorDirectory(home);
  return {
    directory,
    config: join(directory, "config.json"),
    state: join(directory, "state.json"),
    process: join(directory, "process.json"),
    log: join(directory, "connector.log"),
  };
}

export function parsePublicUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("The public URL must be an https:// address, such as https://host.ts.net.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error(
      "The public URL must be an https:// origin without a path, such as https://host.ts.net.",
    );
  return url.origin;
}

export function parseConnectorConfig(raw: string): ConnectorConfig {
  try {
    const value = JSON.parse(raw) as ConnectorConfig;
    if (
      value?.version !== 1 ||
      typeof value.publicUrl !== "string" ||
      parsePublicUrl(value.publicUrl) !== value.publicUrl ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65535 ||
      !Array.isArray(value.apps) ||
      value.apps.some((app) => typeof app !== "string" || !/^[a-z][a-z0-9-]*$/.test(app)) ||
      new Set(value.apps).size !== value.apps.length
    )
      throw new Error();
    return value;
  } catch {
    throw new Error("Invalid Claude connector configuration. Run apps-of-agents claude setup.");
  }
}

export async function loadConnectorConfig(home: string): Promise<ConnectorConfig | undefined> {
  const raw = await readOptional(connectorPaths(home).config);
  return raw === undefined ? undefined : parseConnectorConfig(raw);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The running connector, or undefined when it is stopped or its process is gone. */
export async function readConnectorProcess(home: string): Promise<ConnectorProcess | undefined> {
  const raw = await readOptional(connectorPaths(home).process);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as ConnectorProcess;
    if (
      !Number.isInteger(value.pid) ||
      !Number.isInteger(value.port) ||
      typeof value.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.token)
    )
      return undefined;
    return processAlive(value.pid) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a tunnel for this app must relay to the connector instead of starting the app. */
export async function servedByConnector(home: string, app: string): Promise<boolean> {
  return Boolean((await loadConnectorConfig(home))?.apps.includes(app));
}

export function relayEntry(): string {
  return fileURLToPath(new URL("./relay.js", import.meta.url));
}

/** Settings an app's MCP process reads must not change under the connector that runs it. */
export async function requireConnectorIdle(home: string, app: string, name: string) {
  if ((await servedByConnector(home, app)) && (await readConnectorProcess(home)))
    throw new Error(
      `The Claude connector is running ${name}. Stop it first: apps-of-agents claude stop`,
    );
}
