import { request } from "node:http";
import { resolve } from "node:path";
import { readConnectorProcess } from "./connector.js";

// tunnel-client launches this for an app the Claude connector serves. The connector owns the
// app's only MCP process (a messaging account cannot sign in twice), so this carries the
// tunnel's stdio MCP session to it over the connector's private loopback listener.

const [home, app] = process.argv.slice(2);
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
if (!home || !app || !/^[a-z][a-z0-9-]*$/.test(app))
  fail("Usage: relay.js <apps-of-agents data directory> <app>");
const connector = await readConnectorProcess(resolve(home));
if (!connector)
  fail(`The Claude connector serves ${app} but is not running. Run apps-of-agents claude start.`);

const upgrade = request({
  host: "127.0.0.1",
  port: connector.port,
  path: `/relay/${app}`,
  headers: {
    Connection: "Upgrade",
    Upgrade: "apps-of-agents-relay",
    Authorization: `Bearer ${connector.token}`,
  },
});
upgrade.on("upgrade", (_response, socket, head) => {
  let ending = false;
  if (head.length) process.stdout.write(head);
  socket.pipe(process.stdout);
  process.stdin.pipe(socket);
  // stdin EOF means tunnel-client is done with this session.
  process.stdin.once("end", () => {
    ending = true;
    socket.end();
  });
  socket.once("close", () => {
    if (!ending) console.error(`The Claude connector closed the ${app} session.`);
    process.exit(ending ? 0 : 1);
  });
  socket.on("error", () => {
    /* close follows and decides the exit code. */
  });
});
upgrade.on("response", (response) =>
  fail(`The Claude connector refused the ${app} session (HTTP ${response.statusCode}).`),
);
upgrade.on("error", (error) => fail(`Cannot reach the Claude connector: ${error.message}`));
upgrade.end();
