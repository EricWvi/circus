import { describe, expect, it } from "vitest"

import {
  checkDialAddress,
  checkDialHost,
  checkPort,
  dialAddressOf,
  dialAddressParts,
  isLoopbackHost,
} from "./dial-address"

const problem = (checked: { ok: boolean; problem?: string }) => (checked.ok ? null : checked.problem)

describe("dial addresses", () => {
  it("accept http and https URLs with a name, an IPv4 or a bracketed IPv6 host and an optional port", () => {
    for (const address of [
      "https://box.lan",
      "https://box.lan/",
      "http://box:28286",
      "HTTPS://Box.Example.COM:443",
      "http://192.168.1.40:28286",
      "https://[::1]:28286",
      "https://[fd00::1]",
      "http://my_box.internal.:8080",
      "  https://box.lan  ",
    ]) {
      expect(problem(checkDialAddress(address)), address).toBeNull()
    }
    expect(checkDialAddress(" HTTPS://Box.lan ")).toEqual({ ok: true, value: "https://Box.lan" })
  })

  it("refuse anything else, saying what is wrong", () => {
    const cases: [string, RegExp][] = [
      ["", /Enter an address/],
      ["box.lan:28286", /http:\/\/ or https:\/\//],
      ["ws://box.lan", /http:\/\/ or https:\/\//],
      ["ftp://box.lan", /http:\/\/ or https:\/\//],
      ["https://user:pw@box.lan", /user name and password/],
      ["https://box.lan/circus", /path, query/],
      ["https://box.lan?x=1", /path, query/],
      ["https://box.lan/#top", /path, query/],
      ["https://box.lan:0", /port from 1 to 65535/],
      ["https://box.lan:65536", /port from 1 to 65535/],
      ["https://box.lan:", /port from 1 to 65535/],
      ["https://box.lan:http", /port from 1 to 65535/],
      ["https://", /host name/],
      ["https://bad host", /host name/],
      ["https://[box]", /host name/],
      ["https://fd00::1", /port from 1 to 65535/],
      [`https://${"a".repeat(2050)}`, /at most 2048 bytes/],
    ]
    for (const [address, message] of cases) expect(problem(checkDialAddress(address)), address).toMatch(message)
  })

  it("split into their parts, IPv6 without brackets, and are made from them", () => {
    expect(dialAddressParts("https://[fd00::1]:9000/")).toEqual({ scheme: "https", host: "fd00::1", port: "9000" })
    expect(dialAddressParts("http://box.lan")).toEqual({ scheme: "http", host: "box.lan", port: "" })
    expect(dialAddressParts("box.lan")).toBeNull()
    expect(dialAddressOf({ scheme: "https", host: "fd00::1", port: "9000" })).toBe("https://[fd00::1]:9000")
    expect(dialAddressOf({ scheme: "https", host: "[fd00::1]", port: "" })).toBe("https://[fd00::1]")
    expect(dialAddressOf({ scheme: "http", host: " box.lan ", port: " 28286 " })).toBe("http://box.lan:28286")
  })
})

describe("the host field", () => {
  it("takes names, IPv4 and IPv6 addresses (with or without brackets)", () => {
    expect(checkDialHost(" box.lan ")).toEqual({ ok: true, value: "box.lan" })
    expect(checkDialHost("10.0.0.7")).toEqual({ ok: true, value: "10.0.0.7" })
    expect(checkDialHost("[fd00::1]")).toEqual({ ok: true, value: "fd00::1" })
    expect(checkDialHost("fd00::1")).toEqual({ ok: true, value: "fd00::1" })
  })

  it("says where a port goes, and refuses what isn't a host", () => {
    expect(problem(checkDialHost(""))).toMatch(/host name or IP address/)
    expect(problem(checkDialHost("box.lan:28286"))).toMatch(/Port field/)
    expect(problem(checkDialHost("https://box.lan"))).toMatch(/host name, an IPv4/)
    expect(problem(checkDialHost("box lan"))).toMatch(/host name, an IPv4/)
    expect(problem(checkDialHost("-box"))).toMatch(/host name, an IPv4/)
  })
})

describe("ports", () => {
  it("are 1 to 65535, required unless optional", () => {
    expect(checkPort("1")).toBeNull()
    expect(checkPort(" 65535 ")).toBeNull()
    expect(checkPort("")).toMatch(/Enter a port/)
    expect(checkPort("", { optional: true })).toBeNull()
    for (const port of ["0", "65536", "-1", "80a", "1e3", "100000"]) expect(checkPort(port), port).toMatch(/1 to 65535/)
  })
})

describe("loopback hosts", () => {
  it("are localhost names, 127/8 and ::1", () => {
    for (const host of ["localhost", "LOCALHOST.", "box.localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of ["box.lan", "192.168.1.40", "128.0.0.1", "fd00::1", "localhost.example.com"]) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })
})
