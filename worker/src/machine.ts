import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { endianness, hostname } from "node:os";
import { readBoundedFile } from "./config.js";

/** Match internal/machineid so the control plane can group both roles on a machine. */
function platformId(): string | undefined {
  if (process.platform === "darwin") {
    try {
      const output = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8", timeout: 2000, maxBuffer: 64 << 10, stdio: ["ignore", "pipe", "ignore"],
      });
      return /"IOPlatformUUID" = "([^"]+)"/.exec(output)?.[1];
    } catch {
      return undefined;
    }
  }
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readBoundedFile(path, 4096).toString("utf8").trim();
      if (id && id !== "uninitialized") return id;
    } catch {
      // Try the next OS source before falling back to the hostname.
    }
  }
}

export function machineFacts(clientVersion: string) {
  const host = hostname();
  const raw = platformId() ?? (host && "hostname:" + host);
  if (!raw) throw new Error("no OS machine id and no hostname");
  const machineId = createHash("sha256").update("circus-machine-id:" + raw).digest("hex");
  const goArch: Record<string, string> = { x64: "amd64", ia32: "386", ppc64: endianness() === "LE" ? "ppc64le" : "ppc64" };
  return { hostname: host, machineId, os: process.platform, arch: goArch[process.arch] ?? process.arch, clientVersion };
}
