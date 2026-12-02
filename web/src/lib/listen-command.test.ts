import { describe, expect, it } from "vitest"

import { listenCommand } from "./enroll"

const download = [
  ` [ "$(~/.local/bin/circus version 2>/dev/null)" = v0.3.0 ] || {`,
  `    mkdir -p ~/.local/bin && t="$(mktemp)" &&`,
  `    curl -fsSL -o "$t" https://github.com/EricWvi/circus/releases/download/v0.3.0/circus-v0.3.0-linux-arm64.tar.gz &&`,
  `    tar -xzf "$t" -C ~/.local/bin circus && rm -f "$t"`,
  `  } &&`,
]

describe("the listen-mode setup command", () => {
  it("downloads a release, joins listening as a device and installs the daemon", () => {
    expect(listenCommand({ role: "daemon", serverVersion: "v0.3.0", platform: "linux-arm64" }).split("\n")).toEqual([
      ...download,
      "  ~/.local/bin/circus join --listen --role daemon &&",
      "  ~/.local/bin/circus daemon install",
    ])
  })

  it("installs only the worker for a worker", () => {
    expect(listenCommand({ role: "worker", serverVersion: "v0.3.0", platform: "linux-arm64" }).split("\n").slice(5)).toEqual([
      "  ~/.local/bin/circus join --listen --role worker &&",
      "  ~/.local/bin/circus worker install",
    ])
  })

  it("installs both services for both roles", () => {
    expect(listenCommand({ role: "both", serverVersion: "v0.3.0", platform: "linux-arm64" }).split("\n").slice(5)).toEqual([
      "  ~/.local/bin/circus join --listen --role both &&",
      "  ~/.local/bin/circus daemon install &&",
      "  ~/.local/bin/circus worker install",
    ])
  })

  it("passes a listen port only where it differs from its role's default", () => {
    const join = (role: "daemon" | "worker" | "both", daemonPort?: number, workerPort?: number) =>
      listenCommand({ role, serverVersion: "dev", platform: "linux-amd64", daemonPort, workerPort }).split("\n")[0]
    expect(join("daemon", 28286, 9000)).toBe(" task cli -- join --listen --role daemon &&")
    expect(join("daemon", 9000, 9001)).toBe(" task cli -- join --listen --role daemon --daemon-listen 9000 &&")
    expect(join("worker", 9000, 28287)).toBe(" task cli -- join --listen --role worker")
    expect(join("worker", 28286, 9001)).toBe(" task cli -- join --listen --role worker --worker-listen 9001")
    expect(join("both", 9000, 28287)).toBe(" task cli -- join --listen --role both --daemon-listen 9000 &&")
    expect(join("both", 28286, 9001)).toBe(" task cli -- join --listen --role both --worker-listen 9001 &&")
    expect(join("both", 9000, 9001)).toBe(" task cli -- join --listen --role both --daemon-listen 9000 --worker-listen 9001 &&")
  })

  it("listens on 127.0.0.1 only for each role it sets up, default ports included", () => {
    const join = (role: "daemon" | "worker" | "both", daemonPort?: number, workerPort?: number) =>
      listenCommand({ role, serverVersion: "dev", platform: "linux-amd64", daemonPort, workerPort, localOnly: true }).split("\n")[0]
    expect(join("daemon")).toBe(" task cli -- join --listen --role daemon --daemon-listen 127.0.0.1:28286 &&")
    expect(join("daemon", 9000, 9001)).toBe(" task cli -- join --listen --role daemon --daemon-listen 127.0.0.1:9000 &&")
    expect(join("worker")).toBe(" task cli -- join --listen --role worker --worker-listen 127.0.0.1:28287")
    expect(join("worker", 9000, 9001)).toBe(" task cli -- join --listen --role worker --worker-listen 127.0.0.1:9001")
    expect(join("both")).toBe(
      " task cli -- join --listen --role both --daemon-listen 127.0.0.1:28286 --worker-listen 127.0.0.1:28287 &&",
    )
    expect(join("both", 9000, 28287)).toBe(
      " task cli -- join --listen --role both --daemon-listen 127.0.0.1:9000 --worker-listen 127.0.0.1:28287 &&",
    )
    expect(join("both", 28286, 9001)).toBe(
      " task cli -- join --listen --role both --daemon-listen 127.0.0.1:28286 --worker-listen 127.0.0.1:9001 &&",
    )
    // Before --force, and the rest of the chain as it is.
    expect(
      listenCommand({ role: "worker", serverVersion: "v0.3.0", platform: "linux-arm64", localOnly: true, force: true }).split("\n").slice(5),
    ).toEqual([
      "  ~/.local/bin/circus join --listen --role worker --worker-listen 127.0.0.1:28287 --force &&",
      "  ~/.local/bin/circus worker install",
    ])
  })

  it("runs from a checkout with the daemon in the foreground for a development build, leaving the worker to it", () => {
    expect(listenCommand({ role: "daemon", serverVersion: "dev", platform: "linux-amd64" })).toBe(
      " task cli -- join --listen --role daemon &&\n  task cli -- daemon",
    )
    expect(listenCommand({ role: "worker", serverVersion: "dev", platform: "linux-amd64" })).toBe(
      " task cli -- join --listen --role worker",
    )
    expect(listenCommand({ role: "both", serverVersion: "dev", platform: "linux-amd64", daemonPort: 9000 })).toBe(
      " task cli -- join --listen --role both --daemon-listen 9000 &&\n  task cli -- daemon",
    )
  })

  it("adds --force for a rejoin, after the ports, and has no link or name", () => {
    const release = listenCommand({ role: "worker", serverVersion: "v0.3.0", platform: "linux-arm64", workerPort: 9001, force: true })
    expect(release.split("\n")[5]).toBe("  ~/.local/bin/circus join --listen --role worker --worker-listen 9001 --force &&")
    expect(release).not.toMatch(/--name|printf|join#/)
    expect(listenCommand({ role: "daemon", serverVersion: "dev", platform: "linux-amd64", force: true })).toBe(
      " task cli -- join --listen --role daemon --force &&\n  task cli -- daemon",
    )
  })
})
