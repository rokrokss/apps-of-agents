import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { fixture } from "./helpers.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

test("CLI name, catalog and help describe the implemented scope", async () => {
  const { stdout } = await exec(process.execPath, [cli, "--help"]);
  assert.match(stdout, /Usage: apps-of-agents/);
  assert.ok(!stdout.includes("dot-apps"));
  const result = await exec(process.execPath, [cli, "list", "--json"]);
  const catalog = JSON.parse(result.stdout);
  assert.deepEqual(
    catalog.map((app: { kind: string }) => app.kind),
    ["built-in", "built-in", "built-in", "built-in", "external", "external"],
  );
  assert.equal(catalog[0].events, false);
});

test(
  "offline setup, start, status, logs, stop and credential replacement",
  { timeout: 30_000 },
  async (t) => {
    const { home, binary } = await fixture(t);
    const botFile = join(home, "input-bot");
    const keyFile = join(home, "input-key");
    await writeFile(botFile, "fake-bot-token");
    await writeFile(keyFile, "fake-tunnel-key");
    const command = async (...args: string[]) =>
      exec(process.execPath, [cli, "--home", home, "discord", ...args], {
        env: {
          ...process.env,
          DISCORD_TOKEN: "unrelated-token",
          MCP_COMMAND: "unrelated-command",
          CONTROL_PLANE_API_KEY: "unrelated-key",
        },
      });
    const setup = await command(
      "setup",
      "--tunnel-id",
      "tunnel_test",
      "--tunnel-client",
      binary,
      "--bot-token-file",
      botFile,
      "--tunnel-key-file",
      keyFile,
      "--skip-validation",
      "--json",
    );
    assert.equal(JSON.parse(setup.stdout).toolCount, 99);
    assert.ok(!setup.stdout.includes("fake-bot-token"));
    assert.equal(JSON.parse((await command("start", "--json")).stdout).ready, true);
    assert.equal(JSON.parse((await command("status", "--json")).stdout).processRunning, true);
    await assert.rejects(command("setup", "--skip-validation", "--json"), /Stop Discord/);
    const logfile = join(home, "tunnel-state", "runtime.log");
    await writeFile(logfile, "example fake-bot-token and fake-tunnel-key\n");
    const logs = await command("logs");
    assert.match(logs.stdout, /\[redacted\]/);
    assert.ok(!logs.stdout.includes("fake-bot-token"));
    assert.equal(JSON.parse((await command("stop", "--json")).stdout).processRunning, false);
    await command("setup", "--skip-validation", "--json");
    const calls = (await readFile(join(home, "tunnel-state", "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const call of calls) {
      assert.equal(call.inheritedToken, undefined);
      assert.equal(call.inheritedKey, undefined);
      assert.equal(call.inheritedCommand, undefined);
      assert.ok(!JSON.stringify(call).includes("fake-bot-token"));
    }
  },
);

test(
  "missing configuration produces actionable status and a failing doctor",
  { timeout: 20_000 },
  async (t) => {
    const { home } = await fixture(t);
    const status = await exec(process.execPath, [
      cli,
      "--home",
      home,
      "discord",
      "status",
      "--json",
    ]);
    assert.equal(JSON.parse(status.stdout).state, "not configured");
    await assert.rejects(
      exec(process.execPath, [cli, "--home", home, "discord", "doctor", "--json"]),
      (error: Error & { stdout: string }) => {
        const result = JSON.parse(error.stdout);
        return result.ok === false && result.checks[0].ok === true;
      },
    );
  },
);

test(
  "a Claude-only app is served by the connector the claude commands manage",
  { timeout: 60_000 },
  async (t) => {
    const { home } = await fixture(t);
    const run = (...args: string[]) => exec(process.execPath, [cli, "--home", home, ...args]);
    const fails = (pattern: RegExp, ...args: string[]) =>
      assert.rejects(run(...args), (error: Error & { stderr: string }) =>
        pattern.test(error.stderr),
      );
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
    t.after(() => run("claude", "stop").catch(() => undefined));
    const publicUrl = "https://connector.example.test";
    const setupClaude = () =>
      run(
        "claude",
        "setup",
        "--public-url",
        publicUrl,
        "--apps",
        "discord",
        "--port",
        String(port),
        "--json",
      );

    await fails(
      /Set up discord first/,
      "claude",
      "setup",
      "--public-url",
      publicUrl,
      "--apps",
      "discord",
    );
    const botFile = join(home, "input-bot");
    await writeFile(botFile, "fake-bot-token");
    const discord = JSON.parse(
      (await run("discord", "setup", "--bot-token-file", botFile, "--skip-validation", "--json"))
        .stdout,
    );
    assert.equal(discord.tunnelId, "none (Claude only)");
    assert.equal(discord.next, "apps-of-agents claude setup");
    assert.equal(JSON.parse((await run("discord", "status", "--json")).stdout).state, "no tunnel");
    await fails(/no OpenAI tunnel/, "discord", "start");

    await fails(
      /https:\/\//,
      "claude",
      "setup",
      "--public-url",
      "http://insecure.test",
      "--apps",
      "discord",
    );
    await fails(
      /Unknown app slack/,
      "claude",
      "setup",
      "--public-url",
      publicUrl,
      "--apps",
      "slack",
    );
    const saved = JSON.parse((await setupClaude()).stdout);
    assert.deepEqual(saved.urls, [{ app: "discord", url: `${publicUrl}/discord/mcp` }]);
    assert.equal(JSON.parse((await run("claude", "status", "--json")).stdout).running, false);

    const started = JSON.parse((await run("claude", "start", "--json")).stdout);
    assert.equal(started.running, true);
    assert.equal(started.apps[0].url, `${publicUrl}/discord/mcp`);
    const anonymous = await fetch(`http://127.0.0.1:${port}/discord/mcp`, { method: "POST" });
    assert.equal(anonymous.status, 401);
    await fails(
      /Claude connector is running Discord/,
      "discord",
      "setup",
      "--bot-token-file",
      botFile,
      "--skip-validation",
    );
    await fails(/Stop the Claude connector/, "claude", "setup", "--apps", "discord");
    await fails(/No pending request/, "claude", "approve", "0000-0000");
    assert.deepEqual(JSON.parse((await run("claude", "connections", "--json")).stdout), []);

    const stopped = JSON.parse((await run("claude", "stop", "--json")).stdout);
    assert.equal(stopped.running, false);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/discord/mcp`, { method: "POST" }));
  },
);
