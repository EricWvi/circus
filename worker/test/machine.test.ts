import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { lockFileName } from "../src/instance-lock.js";
import { bootHash, circusInstance, hostBootId, machineId, osUser, passwdHome, type MachineSource } from "../src/machine.js";

// internal/machineid/testdata/vectors.json: the Go side checks the same
// vectors, so both roles of a machine report one machine id.
interface Vectors {
  machine_ids: {
    name: string;
    files: Record<string, string>;
    override: string;
    uid: number;
    container: boolean;
    hostname: string;
    instance: string;
    raw: string;
    want: string;
  }[];
  host_boot_ids: { raw: string; want: string }[];
  lock_names: { url: string; instance: string; role: "daemon" | "worker"; want: string }[];
}

const vectors = JSON.parse(readFileSync(new URL("../../internal/machineid/testdata/vectors.json", import.meta.url), "utf8")) as Vectors;

function source(overrides: Partial<MachineSource> & { files?: Record<string, string> }): MachineSource {
  const files = overrides.files ?? {};
  return {
    platform: "linux", env: {}, uid: 1000, readFile: (path) => files[path], ioreg: () => undefined,
    hostname: () => "box", exists: () => false, ...overrides,
  };
}

describe("shared vectors", () => {
  for (const c of vectors.machine_ids) {
    it(c.name, () => {
      expect(machineId(source({
        files: c.files, uid: c.uid, hostname: () => c.hostname,
        env: { CIRCUS_MACHINE_ID: c.override, CIRCUS_INSTANCE: c.instance },
        exists: (path) => c.container && path === "/run/.containerenv",
      }))).toBe(c.want);
    });
  }
  it("host boot ids", () => {
    for (const c of vectors.host_boot_ids) expect(bootHash(c.raw)).toBe(c.want);
  });
  it("lock file names", () => {
    for (const c of vectors.lock_names) expect(lockFileName(c.role, c.url, c.instance)).toBe(c.want);
  });
});

describe("machineId", () => {
  it("reads macOS's platform UUID and falls back to the hostname", () => {
    const darwin = source({ platform: "darwin", files: { "/etc/machine-id": "ignored" }, ioreg: () => '  "IOPlatformUUID" = "1234-ABCD"\n' });
    const fallback = source({ platform: "darwin" });
    expect(machineId(darwin)).not.toBe(machineId(fallback));
    expect(machineId(fallback)).toBe(machineId(source({})));
    expect(() => machineId(source({ hostname: () => "" }))).toThrow("no OS machine id and no hostname");
  });

  it("mixes in the hostname in a Docker or a Podman container", () => {
    const plain = machineId(source({ files: { "/etc/machine-id": "abc" }, hostname: () => "ctr" }));
    for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
      expect(machineId(source({ files: { "/etc/machine-id": "abc" }, hostname: () => "ctr", exists: (path) => path === marker })))
        .toBe(createHash("sha256").update("circus-machine-id:abc\0uid=1000\0container=ctr").digest("hex"));
    }
    expect(plain).toBe(createHash("sha256").update("circus-machine-id:abc\0uid=1000").digest("hex"));
  });

  it("refuses an invalid CIRCUS_INSTANCE or CIRCUS_MACHINE_ID", () => {
    for (const env of [{ CIRCUS_INSTANCE: "a b" }, { CIRCUS_INSTANCE: "dev.2" }, { CIRCUS_INSTANCE: "a".repeat(33) },
      { CIRCUS_MACHINE_ID: "a\nb" }, { CIRCUS_MACHINE_ID: "m".repeat(257) }]) {
      expect(() => machineId(source({ env, files: { "/etc/machine-id": "abc" } }))).toThrow(ConfigError);
    }
    for (const value of ["", "dev", "Dev_2-x", "a".repeat(32)]) expect(circusInstance({ CIRCUS_INSTANCE: value })).toBe(value);
  });
});

describe("host facts", () => {
  it("reads the boot id, the OS user and the passwd home", () => {
    if (process.platform === "linux") expect(hostBootId()).toMatch(/^[a-f0-9]{64}$/);
    expect(osUser({})).toBe(userInfo().username);
    const home = passwdHome();
    const saved = process.env.HOME;
    process.env.HOME = "/nonexistent/elsewhere";
    try {
      expect(passwdHome()).toBe(home);
    } finally {
      process.env.HOME = saved;
    }
  });
});
