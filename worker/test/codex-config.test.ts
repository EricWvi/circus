import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { type CodexAppServer, CodexProcesses } from "../src/codex/processes.js";
import type { CodexTunnel } from "../src/codex/tunnel.js";
import { spawnGuardedStdio } from "../src/process.js";

const artifact = CODEX_ARTIFACTS[`${process.platform}-${process.arch}`];
const binary = artifact && resolve(import.meta.dirname, "../../node_modules", artifact.package, artifact.binary);
const scratch = resolve(import.meta.dirname, "../../.tmp");

const overrides = [
  // Key, expected value, conflicting home value.
  ["thread_unload_delay_secs", 0, 60],
  ["agents.enabled", false, true],
  ["features.multi_agent", false, true],
  ["features.multi_agent_v2", false, true],
  ["skills.include_instructions", false, true],
  ["cli_auth_credentials_store", "ephemeral", "file"],
] as const;

async function checkOverrides(app: CodexAppServer) {
  try {
    const { config, layers, origins } = await app.client.request<{
      config: unknown;
      layers: { name: { type: string }; config: unknown }[];
      origins: Record<string, { name: { type: string } }>;
    }>("config/read", { includeLayers: true });
    const home = layers.find(({ name }) => name.type === "user");
    const flags = layers.find(({ name }) => name.type === "sessionFlags");
    for (const [key, expected, conflict] of overrides) {
      expect(home?.config).toHaveProperty(key, conflict);
      expect(flags?.config).toHaveProperty(key, expected);
      expect(config).toHaveProperty(key, expected);
      // Codex reports the V2 toggle's origin under its expanded table key.
      const origin = key === "features.multi_agent_v2" ? key + ".enabled" : key;
      expect(origins[origin]?.name.type, origin).toBe("sessionFlags");
    }
  } finally {
    app.release();
  }
}

test.skipIf(!binary || !existsSync(binary))("Codex launch overrides win over local and remote config.toml", async (t) => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "codex-config-"));
  const processes = new CodexProcesses({
    executable: () => binary, clientVersion: "test",
    env: { PATH: process.env.PATH, HOME: root, CIRCUS_HOME: join(root, "worker") },
    spawn: (options, guard) => {
      const toml = overrides.map(([key, , conflict]) => `${key} = ${JSON.stringify(conflict)}`).join("\n");
      writeFileSync(join(options.env!.CODEX_HOME!, "config.toml"), toml);
      return spawnGuardedStdio(options, guard);
    },
  });
  t.onTestFinished(async () => {
    await processes.close();
    rmSync(root, { recursive: true, force: true });
  });

  const launch = { providerId: "provider", providerUpdatedAtUnixMs: 1n };
  const local = await processes.acquire({ ...launch, codexApiKey: "fake-api-key" });
  await checkOverrides(local);

  // Exercise the remote credential override independently of the API-key path.
  writeFileSync(join(local.home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", tokens: { access_token: "e30.e30.fixture", account_id: "fixture-account" },
  }), { mode: 0o600 });
  const tunnel = {
    deviceId: "device", ready: Promise.resolve("ws://127.0.0.1:1/fixture"), registrationUrl: async () => "ws://127.0.0.1:1/registered",
    closed: new AbortController().signal, claim: () => () => {},
  } as CodexTunnel;
  const remote = await processes.acquire(launch, undefined, undefined, tunnel);
  await checkOverrides(remote);
});
