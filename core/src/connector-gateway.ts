import { resolve } from "node:path";
import { loadConnectorConfig } from "@apps-of-agents/runtime";
import { withAppLock } from "@apps-of-agents/managed-mcp";
import { startGateway } from "@apps-of-agents/connector";
import { appCommands } from "./connector.js";

// The connector's background process, started by apps-of-agents claude start. It holds the
// connector lock for its lifetime, so setup cannot change what it serves underneath it.
const home = process.argv[2];
try {
  if (!home) throw new Error("Missing apps-of-agents data directory.");
  const directory = resolve(home);
  await withAppLock(directory, "connector", async () => {
    const config = await loadConnectorConfig(directory);
    if (!config)
      throw new Error("The Claude connector is not set up. Run apps-of-agents claude setup.");
    const gateway = await startGateway({ home: directory, config, apps: appCommands(directory) });
    console.error(
      `[connector] ${new Date().toISOString()} serving ${config.apps.join(", ")} at ${config.publicUrl} (127.0.0.1:${gateway.publicPort}).`,
    );
    await new Promise<void>((done) => {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, done);
    });
    console.error("[connector] stopping.");
    await gateway.close();
  });
} catch (error) {
  console.error(`[connector] ${(error as Error).message}`);
  process.exitCode = 1;
}
