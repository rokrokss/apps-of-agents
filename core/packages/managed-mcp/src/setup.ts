import { readFile } from "node:fs/promises";
import * as prompts from "@clack/prompts";
import { requireConnectorIdle, tunnelClient, validateSecret } from "@apps-of-agents/runtime";
import { loadConfig, readSecrets } from "./config.js";

export interface SetupOptions {
  tunnelId?: string;
  tunnelKeyFile?: string;
  tunnelClient?: string;
  skipInstall?: boolean;
  json?: boolean;
  // Programmatic input for the local UI; never exposed as command-line flags.
  tunnelKey?: string;
  progress?: (stage: "runtime" | "credentials" | "install" | "save") => void;
}
function answer(value: string | symbol): string {
  if (prompts.isCancel(value)) throw new Error("Setup cancelled. No configuration was changed.");
  return value as string;
}
export async function prepareSetup(home: string, app: string, options: SetupOptions) {
  options.progress?.("runtime");
  const previous = await loadConfig(home, app);
  const saved = previous
    ? await readSecrets(home, app, previous).catch(() => ({}) as Record<string, string>)
    : {};
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.json);
  await requireConnectorIdle(home, app, app);
  const value = async (
    provided: string | undefined,
    existing: string | undefined,
    label: string,
    flag: string,
  ) => {
    if (provided !== undefined) return provided.trim();
    if (existing !== undefined) return existing;
    if (!interactive) throw new Error(`Provide ${flag}, or run setup in an interactive terminal.`);
    return answer(await prompts.text({ message: label })).trim();
  };
  const credential = async (
    file: string | undefined,
    existing: string | undefined,
    label: string,
    flag: string,
    provided?: string,
  ) => {
    if (provided) return validateSecret(provided, label);
    if (file) return validateSecret(await readFile(file, "utf8"), label);
    if (existing) return existing;
    if (!interactive)
      throw new Error(`Provide ${flag} FILE, or run setup in an interactive terminal.`);
    return validateSecret(answer(await prompts.password({ message: label })), label);
  };
  // Without a tunnel ID the app is set up for Claude only, through apps-of-agents claude.
  const tunnelId =
    options.tunnelId?.trim() ||
    previous?.tunnelId ||
    (interactive
      ? answer(
          await prompts.text({
            message: "OpenAI tunnel ID (leave blank to use it from Claude only)",
            placeholder: "tunnel_…",
          }),
        ).trim()
      : "") ||
    undefined;
  const binary = tunnelId
    ? await tunnelClient(home, options.tunnelClient || previous?.tunnelClient)
    : undefined;
  options.progress?.("credentials");
  if (tunnelId && !/^tunnel_[a-zA-Z0-9_-]+$/.test(tunnelId))
    throw new Error(
      "Invalid tunnel ID. Obtain one from https://platform.openai.com/settings/organization/tunnels",
    );
  const tunnel = tunnelId
    ? await credential(
        options.tunnelKeyFile,
        saved.tunnel,
        "OpenAI tunnel runtime key",
        "--tunnel-key-file",
        options.tunnelKey,
      )
    : undefined;
  // Settings and credentials to save; both leave the tunnel out when there is none.
  const tunnelSettings = tunnelId ? { tunnelId, tunnelClient: binary } : {};
  const tunnelCredentials: Record<string, string> = tunnel ? { tunnel } : {};
  return { previous, saved, interactive, value, credential, tunnelSettings, tunnelCredentials };
}
