import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import * as prompts from "@clack/prompts";
import {
  connectorPaths,
  executable,
  loadConnectorConfig,
  parsePublicUrl,
  privateDirectory,
  privateWrite,
  readConnectorProcess,
  runCommand,
  tunnelEnvironment,
  type ConnectorConfig,
  type RuntimeStatus,
} from "@apps-of-agents/runtime";
import { managedRuntime, loadConfig, showLogs, withAppLock } from "@apps-of-agents/managed-mcp";
import {
  connectorStatus,
  connectorUrls,
  decideByCode,
  disconnect,
  listConnections,
  startConnector,
  stopConnector,
  type AppCommand,
  type ConnectorStatus,
} from "@apps-of-agents/connector";
import { discordEntry, discordRuntime, loadDiscordConfig } from "@apps-of-agents/discord";
import { loadRedditConfig, redditEntry, redditRuntime } from "@apps-of-agents/reddit";
import { telegram } from "@apps-of-agents/telegram";
import { whatsapp } from "@apps-of-agents/whatsapp";

// Claude reaches apps through one connector on this computer: a public HTTPS address (Tailscale
// Funnel or the owner's reverse proxy) in front of a loopback listener with OAuth. Claude Duet
// uses the account's connectors, so it needs nothing more.

export const DEFAULT_CONNECTOR_PORT = 3220;
export const connectorApps = [
  { id: "discord", name: "Discord", entry: () => discordEntry() },
  { id: "telegram", name: "Telegram", entry: () => telegram.entry },
  { id: "whatsapp", name: "WhatsApp", entry: () => whatsapp.entry },
  { id: "reddit", name: "Reddit", entry: () => redditEntry() },
] as const;
export type ConnectorAppId = (typeof connectorApps)[number]["id"];

export function gatewayEntry(): string {
  return fileURLToPath(new URL("./connector-gateway.js", import.meta.url));
}

/** Each served app runs the same MCP entrypoint its tunnel would start. */
export function appCommands(home: string): AppCommand[] {
  const env = Object.fromEntries(
    Object.entries(tunnelEnvironment(home)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  return connectorApps.map((app) => ({
    id: app.id,
    name: app.name,
    command: process.execPath,
    args: [app.entry(), home],
    env,
    cwd: home,
  }));
}

/** Whether an app is set up, and whether its OpenAI tunnel is running. */
export async function appTunnel(
  home: string,
  app: ConnectorAppId,
): Promise<{ configured: boolean; tunnel?: RuntimeStatus }> {
  if (app === "discord") {
    const config = await loadDiscordConfig(home);
    return config
      ? { configured: true, tunnel: await (await discordRuntime(home, config)).status() }
      : { configured: false };
  }
  if (app === "reddit") {
    const config = await loadRedditConfig(home);
    return config
      ? { configured: true, tunnel: await (await redditRuntime(home, config)).status() }
      : { configured: false };
  }
  const managed = app === "telegram" ? telegram : whatsapp;
  const config = await loadConfig(home, app);
  return config
    ? { configured: true, tunnel: await (await managedRuntime(home, managed, config)).status() }
    : { configured: false };
}

/** The public address Tailscale Funnel gives this computer. Funnel itself stays the owner's step. */
export async function tailscaleUrl(): Promise<string> {
  const binary = await executable("tailscale").catch(() => {
    throw new Error("Cannot find the tailscale command. Install Tailscale, or pass --public-url.");
  });
  const status = JSON.parse(
    await runCommand(binary, ["status", "--json"], process.env, 10_000),
  ) as {
    Self?: { DNSName?: string };
  };
  const name = status.Self?.DNSName?.replace(/\.$/, "");
  if (!name) throw new Error("Tailscale is not signed in. Sign in, then run setup again.");
  return `https://${name}`;
}

export interface ConnectorSetupInput {
  publicUrl?: string;
  apps?: string[];
  port?: number;
}

// Both the CLI and the setup center save through here.
export async function configureConnector(home: string, input: ConnectorSetupInput) {
  if (await readConnectorProcess(home))
    throw new Error("Stop the Claude connector before changing it: apps-of-agents claude stop");
  return withAppLock(home, "connector", async () => {
    const previous = await loadConnectorConfig(home).catch(() => undefined);
    const publicUrl = input.publicUrl ?? previous?.publicUrl;
    if (!publicUrl)
      throw new Error("Provide the public HTTPS address: --public-url or --tailscale.");
    const port = input.port ?? previous?.port ?? DEFAULT_CONNECTOR_PORT;
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
      throw new Error("The connector port must be between 1024 and 65535.");
    const apps = [...new Set(input.apps ?? previous?.apps ?? [])];
    if (!apps.length)
      throw new Error("Choose at least one app: --apps discord,telegram,whatsapp,reddit");
    for (const app of apps)
      if (!connectorApps.some((known) => known.id === app))
        throw new Error(`Unknown app ${app}. Choose from discord, telegram, whatsapp and reddit.`);
    // A tunnel started before the change still runs its own MCP process; the connector would
    // start a second one (or the reverse), so changed apps must have their tunnel stopped.
    const changed = [...new Set([...apps, ...(previous?.apps ?? [])])].filter(
      (app) => apps.includes(app) !== Boolean(previous?.apps.includes(app)),
    );
    for (const app of apps) {
      const state = await appTunnel(home, app as ConnectorAppId);
      if (!state.configured) throw new Error(`Set up ${app} first: apps-of-agents ${app} setup`);
    }
    for (const app of changed) {
      const state = await appTunnel(home, app as ConnectorAppId);
      if (state.tunnel?.processRunning)
        throw new Error(
          `Stop ${app}'s tunnel before changing whether Claude uses it: apps-of-agents ${app} stop`,
        );
    }
    const config: ConnectorConfig = {
      version: 1,
      publicUrl: parsePublicUrl(publicUrl),
      port,
      apps,
    };
    const paths = connectorPaths(home);
    await privateDirectory(paths.directory);
    await privateWrite(paths.config, JSON.stringify(config, null, 2) + "\n");
    return {
      configured: true,
      publicUrl: config.publicUrl,
      port: config.port,
      urls: connectorUrls(config),
      next: "apps-of-agents claude start",
    };
  });
}

function printStatus(status: ConnectorStatus, json = false) {
  if (json) return console.log(JSON.stringify(status, null, 2));
  if (!status.configured) return console.log("Not set up. Run apps-of-agents claude setup.");
  console.log(
    `${status.running ? "running" : "stopped"} · ${status.publicUrl} → 127.0.0.1:${status.port}`,
  );
  for (const app of status.apps)
    console.log(
      `${app.id.padEnd(9)} ${app.state.padEnd(9)} ${app.url}${app.tunnelSessions ? ` · tunnel relayed` : ""}${app.error ? `\n          ${app.error}` : ""}`,
    );
  for (const item of status.pending)
    console.log(
      `Waiting: ${item.client} → ${item.appName}, code ${item.code}. Approve with apps-of-agents claude approve ${item.code}`,
    );
  if (status.running) console.log(`${status.connections} Claude connection(s).`);
}

async function relayedTunnels(home: string, config: ConnectorConfig | undefined) {
  const running: string[] = [];
  for (const app of config?.apps ?? [])
    if (
      (await appTunnel(home, app as ConnectorAppId).catch(() => undefined))?.tunnel?.processRunning
    )
      running.push(app);
  return running;
}

export function registerClaude(program: Command, home: () => string): void {
  const claude = program
    .command("claude")
    .description(
      "Serve apps to Claude and Claude Duet as custom connectors (public HTTPS + OAuth)",
    );
  claude
    .command("setup")
    .description("Choose the public HTTPS address and the apps Claude may use")
    .option("--public-url <url>", "Public https:// origin that forwards to the connector port")
    .option("--tailscale", "Use this computer's Tailscale Funnel address")
    .option("--apps <ids>", "Comma-separated apps: discord,telegram,whatsapp,reddit")
    .option(
      "--port <port>",
      `Loopback port the public address forwards to (default ${DEFAULT_CONNECTOR_PORT})`,
    )
    .option("--json", "Print JSON without prompting")
    .action(
      async (options: {
        publicUrl?: string;
        tailscale?: boolean;
        apps?: string;
        port?: string;
        json?: boolean;
      }) => {
        const directory = home();
        const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.json);
        const previous = await loadConnectorConfig(directory).catch(() => undefined);
        let publicUrl = options.tailscale ? await tailscaleUrl() : options.publicUrl;
        if (!publicUrl && !previous && interactive) {
          const answer = await prompts.text({
            message: "Public HTTPS address that forwards to this computer",
            placeholder: "https://your-computer.your-tailnet.ts.net",
          });
          if (prompts.isCancel(answer)) throw new Error("Setup cancelled. Nothing was changed.");
          publicUrl = answer;
        }
        let apps = options.apps
          ?.split(",")
          .map((app) => app.trim())
          .filter(Boolean);
        if (!apps && !previous && interactive) {
          const choice = await prompts.multiselect({
            message: "Apps Claude may use",
            options: connectorApps.map((app) => ({ value: app.id, label: app.name })),
          });
          if (prompts.isCancel(choice)) throw new Error("Setup cancelled. Nothing was changed.");
          apps = choice;
        }
        if (options.port !== undefined && !/^\d+$/.test(options.port))
          throw new Error("The connector port must be a number.");
        const result = await configureConnector(directory, {
          publicUrl,
          apps,
          port: options.port === undefined ? undefined : Number(options.port),
        });
        if (options.json) return console.log(JSON.stringify(result, null, 2));
        console.log(`Saved. ${result.publicUrl} must forward to 127.0.0.1:${result.port}.`);
        if (options.tailscale)
          console.log(`Turn on Funnel for it: tailscale funnel --bg ${result.port}`);
        for (const { app, url } of result.urls) console.log(`${app.padEnd(9)} ${url}`);
        console.log(`Next: ${result.next}`);
      },
    );
  for (const action of ["start", "restart"] as const)
    claude
      .command(action)
      .description(
        action === "start" ? "Start the connector in the background" : "Restart the connector",
      )
      .option("--json", "Print JSON status")
      .action(async (options: { json?: boolean }) => {
        const directory = home();
        if (action === "restart") await stopConnector(directory);
        const status = await startConnector(directory, gatewayEntry());
        printStatus(status, options.json);
        if (!options.json && action === "start")
          console.log(
            "Add each URL in claude.ai: Plugins → Add → Add custom connector. Approve the code it shows with apps-of-agents claude approve CODE.",
          );
      });
  claude
    .command("stop")
    .description("Stop the connector; Claude cannot reach the apps until it starts again")
    .option("--json", "Print JSON status")
    .action(async (options: { json?: boolean }) => {
      const directory = home();
      const relayed = await relayedTunnels(
        directory,
        await loadConnectorConfig(directory).catch(() => undefined),
      );
      const status = await stopConnector(directory);
      printStatus(status, options.json);
      if (relayed.length && !options.json)
        console.log(
          `The ${relayed.join(", ")} tunnel${relayed.length > 1 ? "s go" : " goes"} through the connector. After starting it again, restart ${relayed.length > 1 ? "them" : "it"}: apps-of-agents ${relayed[0]} restart`,
        );
    });
  claude
    .command("status")
    .description("Show the public address, each app and approvals waiting")
    .option("--json", "Print JSON status")
    .action(async (options: { json?: boolean }) =>
      printStatus(await connectorStatus(home()), options.json),
    );
  for (const decision of ["approve", "deny"] as const)
    claude
      .command(`${decision} <code>`)
      .description(
        `${decision === "approve" ? "Approve" : "Deny"} the connection whose consent page shows this code`,
      )
      .action(async (code: string) => {
        const match = await decideByCode(home(), code, decision);
        console.log(
          decision === "approve"
            ? `Approved ${match.client} for ${match.appName}. Its browser window continues on its own.`
            : `Denied ${match.client} for ${match.appName}.`,
        );
      });
  claude
    .command("connections")
    .description("List Claude connections and when each last called a tool")
    .option("--json", "Print JSON")
    .action(async (options: { json?: boolean }) => {
      const connections = await listConnections(home());
      if (options.json) return console.log(JSON.stringify(connections, null, 2));
      if (!connections.length) return console.log("No Claude connections.");
      for (const item of connections)
        console.log(
          `${item.id}  ${item.app.padEnd(9)} ${item.client} · since ${item.created.slice(0, 10)} · last tool ${item.lastToolAt?.replace("T", " ").slice(0, 16) ?? "never"}${item.current ? "" : " · address changed, reconnect"}`,
        );
    });
  claude
    .command("disconnect <id>")
    .description("End a Claude connection; Claude must connect and be approved again")
    .action(async (id: string) => {
      await disconnect(home(), id);
      console.log(`Disconnected ${id}.`);
    });
  claude
    .command("logs")
    .description("Read the connector log")
    .option("-f, --follow", "Follow new log output until Ctrl-C")
    .action(async (options: { follow?: boolean }) => {
      await showLogs(connectorPaths(home()).log, [], Boolean(options.follow));
    });
  claude.addHelpText(
    "after",
    "\nFirst use: setup → start, then add each app URL to Claude and approve its code.\nThe public address must forward to the connector port, e.g. tailscale funnel --bg 3220.",
  );
}
