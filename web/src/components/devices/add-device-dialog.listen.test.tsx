// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { MOCK_DIAL_TIMEOUT_MS } from "@/api/mock/listen"
import { addListenDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, ConnectMachineRequest, ConnectMachineResponse } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { DevicesPage } from "@/routes/devices-page"
import { chooseAdd } from "@/test/add-menu"
import { advance, renderWithBackend } from "@/test/render"

const NOW = Date.parse("2026-11-17T12:00:00Z")
const TOKEN = "Zq3xY-8kLm2PwN7vR4tB1sD6fH9jK0aC5eG3iU7oQxw"

/**
 * The devices page on the demo data (with the listen demo's lab-nas).
 * `version` answers getServerVersion in place of the mock (which answers
 * "dev"); `connect` stands in for connectMachine. The requests it was
 * asked are in `requests`.
 */
async function renderPage({
  state = seedState(NOW),
  version,
  connect: connectWith,
}: {
  state?: MockState
  version?: () => Promise<string>
  connect?: (req: ConnectMachineRequest, real: () => Promise<ConnectMachineResponse>) => Promise<ConnectMachineResponse>
} = {}) {
  addListenDemo(state, NOW)
  const requests: ConnectMachineRequest[] = []
  const router = createMemoryRouter(
    [{ path: "/devices", element: <SidebarProvider><DevicesPage /></SidebarProvider> }],
    { initialEntries: ["/devices"] },
  )
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    machines: {
      ...client.machines,
      getServerVersion: version ?? client.machines.getServerVersion,
      connectMachine: (req) => {
        requests.push(structuredClone(req))
        const real = () => client.machines.connectMachine(req)
        return connectWith ? connectWith(req, real) : real()
      },
    },
  })
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, requests }
}

const dialog = () => within(screen.getByRole("dialog"))
const roleChoice = () => within(dialog().getByRole("group", { name: "Role" }))
const directionChoice = () => within(dialog().getByRole("group", { name: "Connection" }))
const command = () => document.querySelector("[role=dialog] pre code")?.textContent ?? null
const hosts = () => dialog().getAllByRole<HTMLInputElement>("textbox", { name: "Host" })
const ports = () => dialog().getAllByRole<HTMLInputElement>("textbox", { name: "Port" })
const token = () => dialog().getByRole<HTMLInputElement>("textbox", { name: "Pairing token" })
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })

async function openListen(item = "Add device") {
  await chooseAdd(item)
  fireEvent.click(directionChoice().getByRole("radio", { name: "Server connects to the device" }))
  await advance(10)
}

async function connect() {
  fireEvent.click(dialog().getByRole("button", { name: "Connect" }))
  await advance(10)
}

async function chooseScheme(name: "http" | "https", index = 0) {
  fireEvent.keyDown(dialog().getAllByRole("combobox", { name: "Scheme" })[index], { key: "Enter" })
  await advance(0)
  fireEvent.click(screen.getByRole("option", { name }))
  await advance(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  fireEvent.pointerDown(document.body)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the add device dialog in listen mode", () => {
  it("starts with the device connecting to the server, and keeps the role, the name and the platform across a switch", async () => {
    await renderPage({ version: () => Promise.resolve("v0.3.0") })
    await chooseAdd("Add device")
    expect(directionChoice().getByRole("radio", { name: "Device connects to the server" })).toHaveProperty("checked", true)
    expect(dialog().getByRole("button", { name: "Generate link" })).toBeTruthy()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    type(dialog().getByRole("textbox", { name: "Name (optional)" }), "lab-1")
    fireEvent.keyDown(dialog().getByRole("combobox", { name: "Platform" }), { key: "Enter" })
    await advance(0)
    fireEvent.click(screen.getByRole("option", { name: "macOS Intel" }))
    await advance(0)

    fireEvent.click(directionChoice().getByRole("radio", { name: "Server connects to the device" }))
    await advance(10)
    expect(dialog().queryByRole("button", { name: "Generate link" })).toBeNull()
    expect(roleChoice().getByRole("radio", { name: /^Both/ })).toHaveProperty("checked", true)
    expect(dialog().getByRole<HTMLInputElement>("textbox", { name: "Name (optional)" }).value).toBe("lab-1")
    expect(dialog().getByRole("combobox", { name: "Platform" }).textContent).toBe("macOS Intel")
    expect(command()).toContain("circus-v0.3.0-darwin-amd64.tar.gz")

    fireEvent.click(directionChoice().getByRole("radio", { name: "Device connects to the server" }))
    await advance(10)
    expect(roleChoice().getByRole("radio", { name: /^Both/ })).toHaveProperty("checked", true)
    expect(dialog().getByRole<HTMLInputElement>("textbox", { name: "Name (optional)" }).value).toBe("lab-1")
    expect(dialog().getByRole("combobox", { name: "Platform" }).textContent).toBe("macOS Intel")
  })

  it("shows the release command for each role, with a listen port only where it differs, and no link, name or expiry", async () => {
    await renderPage({ version: () => Promise.resolve("v0.3.0") })
    await openListen()
    expect(command()!.split("\n").slice(-2)).toEqual([
      "  ~/.local/bin/circus join --listen --role daemon &&",
      "  ~/.local/bin/circus daemon install",
    ])
    expect(command()).not.toMatch(/--name|join#|printf/)
    expect(dialog().queryByText(/expires/)).toBeNull()
    expect(dialog().getByText("The command prints a pairing token. Enter it below with the machine's address.")).toBeTruthy()
    type(dialog().getByRole("textbox", { name: "Listen port" }), "9000")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --daemon-listen 9000 &&")

    fireEvent.click(roleChoice().getByRole("radio", { name: /^Worker/ }))
    expect(dialog().getByRole<HTMLInputElement>("textbox", { name: "Listen port" }).value).toBe("28287")
    expect(command()!.split("\n").slice(-2)).toEqual([
      "  ~/.local/bin/circus join --listen --role worker &&",
      "  ~/.local/bin/circus worker install",
    ])
    expect(dialog().getByText(/The worker needs Node.js 24/)).toBeTruthy()

    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    expect(dialog().queryByRole("textbox", { name: "Listen port" })).toBeNull()
    type(dialog().getByRole("textbox", { name: "Worker listen port" }), "9001")
    expect(command()!.split("\n").slice(-3)).toEqual([
      "  ~/.local/bin/circus join --listen --role both --daemon-listen 9000 --worker-listen 9001 &&",
      "  ~/.local/bin/circus daemon install &&",
      "  ~/.local/bin/circus worker install",
    ])
    // One address per role, its port following that role's listen port.
    expect(dialog().getByRole("group", { name: "Device address" })).toBeTruthy()
    expect(dialog().getByRole("group", { name: "Worker address" })).toBeTruthy()
    expect(ports().map((p) => p.value)).toEqual(["9000", "9001"])
  })

  it("listens on this machine only when asked, for each role and port, leaving the addresses as they are", async () => {
    await renderPage({ version: () => Promise.resolve("v0.3.0") })
    await openListen()
    const localOnly = () => dialog().getByRole("checkbox", { name: "Listen on this machine only (127.0.0.1)" })
    expect(localOnly().getAttribute("aria-checked")).toBe("false")
    // No description of its own.
    expect(localOnly().getAttribute("aria-describedby")).toBeNull()
    expect(localOnly().closest("label")!.textContent).toBe("Listen on this machine only (127.0.0.1)")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon &&")

    const portHint = () => dialog().getByRole("textbox", { name: "Listen port" }).getAttribute("aria-describedby")!
    expect(document.getElementById(portHint())!.textContent).toBe("The port circus listens on, on all of the machine's network interfaces.")

    fireEvent.click(localOnly())
    expect(localOnly().getAttribute("aria-checked")).toBe("true")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --daemon-listen 127.0.0.1:28286 &&")
    // The port's hint says where it listens now.
    expect(document.getElementById(portHint())!.textContent).toBe("The port circus listens on, on 127.0.0.1 only.")
    type(dialog().getByRole("textbox", { name: "Listen port" }), "9000")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --daemon-listen 127.0.0.1:9000 &&")
    // The address the server dials isn't changed by it.
    expect([hosts()[0].value, ports()[0].value]).toEqual(["", "9000"])

    fireEvent.click(roleChoice().getByRole("radio", { name: /^Worker/ }))
    expect(localOnly().getAttribute("aria-checked")).toBe("true")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role worker --worker-listen 127.0.0.1:28287 &&")
    type(dialog().getByRole("textbox", { name: "Listen port" }), "9001")
    expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role worker --worker-listen 127.0.0.1:9001 &&")

    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    expect(command()!.split("\n").at(-3)).toBe(
      "  ~/.local/bin/circus join --listen --role both --daemon-listen 127.0.0.1:9000 --worker-listen 127.0.0.1:9001 &&",
    )
    type(dialog().getByRole("textbox", { name: "Device listen port" }), "28286")
    type(dialog().getByRole("textbox", { name: "Worker listen port" }), "28287")
    expect(command()!.split("\n").at(-3)).toBe(
      "  ~/.local/bin/circus join --listen --role both --daemon-listen 127.0.0.1:28286 --worker-listen 127.0.0.1:28287 &&",
    )
    expect(ports().map((p) => p.value)).toEqual(["28286", "28287"])

    fireEvent.click(localOnly())
    expect(command()!.split("\n").at(-3)).toBe("  ~/.local/bin/circus join --listen --role both &&")
  })

  it("shows the development command, without a platform, for a development server", async () => {
    await renderPage()
    await openListen()
    expect(command()).toBe(" task cli -- join --listen --role daemon &&\n  task cli -- daemon")
    expect(dialog().getByText(/This server is a development build \(dev\)/)).toBeTruthy()
    expect(dialog().queryByRole("combobox", { name: "Platform" })).toBeNull()
  })

  it("checks the listen ports as typed", async () => {
    await renderPage()
    await openListen()
    const port = dialog().getByRole("textbox", { name: "Listen port" })
    for (const bad of ["0", "65536", "80a"]) {
      type(port, bad)
      expect(dialog().getByText("Use a port from 1 to 65535.")).toBeTruthy()
      expect(port.getAttribute("aria-invalid")).toBe("true")
    }
    type(port, "")
    expect(dialog().getByText("Enter a port.")).toBeTruthy()
    type(port, "65535")
    expect(dialog().queryByText(/Use a port|Enter a port/)).toBeNull()
  })

  it("says why there is no command when the server's version can't be read, and tries again", async () => {
    let reported = false
    await renderPage({
      version: () => (reported ? Promise.resolve("v0.3.0") : Promise.reject(new ApiError("unavailable", "no"))),
    })
    await openListen()
    expect(dialog().getByRole("alert").textContent).toMatch(/^Couldn't load the command: ./)
    expect(command()).toBeNull()
    reported = true
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }))
    await advance(10)
    expect(command()).toContain("--role daemon")
  })

  it("asks for the host and the token before connecting, with focus on the first one missing", async () => {
    const { requests } = await renderPage()
    await openListen()
    // Nothing is said before Connect is pressed.
    expect(dialog().queryByRole("alert")).toBeNull()
    await connect()
    expect(requests).toEqual([])
    expect(dialog().getByText("Enter the machine's host name or IP address.")).toBeTruthy()
    expect(dialog().getByText("Enter the pairing token the command printed.")).toBeTruthy()
    expect(document.activeElement).toBe(hosts()[0])
    type(hosts()[0], "box.lan:9000")
    expect(dialog().getByText("Put the port in the Port field.")).toBeTruthy()
    type(hosts()[0], "box.lan")
    type(ports()[0], "70000")
    await connect()
    expect(document.activeElement).toBe(ports()[0])
    type(ports()[0], "")
    await connect()
    expect(document.activeElement).toBe(token())
    expect(requests).toEqual([])
  })

  it("connects: the address follows the listen port until its own port is edited, and the dialog says it joined", async () => {
    const { requests } = await renderPage()
    await openListen()
    type(dialog().getByRole("textbox", { name: "Name (optional)" }), "lab-1")
    type(dialog().getByRole("textbox", { name: "Listen port" }), "9000")
    expect(ports()[0].value).toBe("9000")
    type(ports()[0], "443")
    type(dialog().getByRole("textbox", { name: "Listen port" }), "9001")
    expect(ports()[0].value).toBe("443")
    type(hosts()[0], " build-box.lan ")
    type(token(), ` ${TOKEN} `)
    await connect()
    expect(requests).toEqual([
      { role: "daemon", name: "lab-1", pairingToken: TOKEN, daemonAddress: "http://build-box.lan:443" },
    ])
    expect(screen.getByRole("dialog", { name: "lab-1 is connected" })).toBeTruthy()
    expect(dialog().getByText("It's in your device list now.")).toBeTruthy()
  })

  it("dials the listener over http by default; https leaves the port to the proxy until it is edited", async () => {
    const { requests } = await renderPage()
    await openListen()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    const scheme = (i: number) => dialog().getAllByRole("combobox", { name: "Scheme" })[i].textContent
    expect([scheme(0), scheme(1)]).toEqual(["http", "http"])
    expect(ports().map((p) => p.value)).toEqual(["28286", "28287"])
    // https: the proxy's default port (443), shown as empty with 443 as its placeholder.
    await chooseScheme("https", 0)
    expect(ports().map((p) => p.value)).toEqual(["", "28287"])
    expect(ports()[0].placeholder).toBe("443")
    // Back to http: the listen port again, following it.
    await chooseScheme("http", 0)
    type(dialog().getByRole("textbox", { name: "Device listen port" }), "9000")
    expect(ports()[0].value).toBe("9000")
    // An edited port stays across scheme changes.
    type(ports()[1], "8443")
    await chooseScheme("https", 1)
    expect(ports()[1].value).toBe("8443")
    await chooseScheme("http", 1)
    expect(ports()[1].value).toBe("8443")
    await chooseScheme("https", 0)
    type(hosts()[0], "box.example.com")
    type(hosts()[1], "box.lan")
    type(token(), TOKEN)
    await connect()
    expect(requests[0]).toMatchObject({ daemonAddress: "https://box.example.com", workerAddress: "http://box.lan:8443" })
  })

  it("fills scheme, host and port from a whole address pasted into the host", async () => {
    await renderPage()
    await openListen()
    fireEvent.paste(hosts()[0], { clipboardData: { getData: () => "http://[fd00::7]:8080/" } })
    await advance(0)
    expect(hosts()[0].value).toBe("fd00::7")
    expect(ports()[0].value).toBe("8080")
    expect(dialog().getByRole("combobox", { name: "Scheme" }).textContent).toBe("http")
  })

  it("warns that tokens travel in clear text with http to a host that isn't this machine's", async () => {
    await renderPage()
    await openListen()
    const warning = () => dialog().queryByText(/With http, tokens travel in clear text/)
    // Not before there is a host.
    expect(warning()).toBeNull()
    type(hosts()[0], "192.168.1.40")
    expect(warning()).toBeTruthy()
    type(hosts()[0], "localhost")
    expect(warning()).toBeNull()
    type(hosts()[0], "127.0.0.1")
    expect(warning()).toBeNull()
    type(hosts()[0], "box.lan")
    expect(warning()).toBeTruthy()
    await chooseScheme("https")
    expect(warning()).toBeNull()
  })

  it.each([
    ["refused.lan", "Couldn't reach the machine at this address. Check the host and the port, and that circus runs there.", "dial tcp 192.0.2.17:28286: connect: connection refused"],
    ["tls.lan", "The TLS connection failed. Check the certificate, or use http if nothing serves https in front of the machine.", "tls: failed to verify certificate: x509: certificate signed by unknown authority"],
    ["busy.lan", "Another server is connected to this machine.", null],
    ["nginx.lan", "Something answered at this address, but not circus. Check the port.", "unexpected status 404 Not Found"],
    ["paired.lan", "The machine is already paired. Run the command there again (with --force) for a new pairing token.", null],
    ["handshake.lan", "The machine answered, but the connection couldn't be set up. Update circus on it.", "welcome: protocol version 2 is not supported"],
  ])("says what went wrong at %s, under its address, and lets the user try again", async (host, message, detail) => {
    const { requests } = await renderPage()
    await openListen()
    type(hosts()[0], host)
    type(token(), TOKEN)
    await connect()
    const group = within(dialog().getByRole("group", { name: "Address" }))
    const alert = group.getByRole("alert")
    expect(alert.querySelector("p")!.textContent).toBe(message)
    expect(alert.querySelectorAll("p")[1]?.textContent ?? null).toBe(detail)
    expect(hosts()[0].getAttribute("aria-describedby")).toContain(alert.id)
    type(hosts()[0], "build-box.lan")
    await connect()
    expect(requests.length).toBe(2)
    expect(screen.getByRole("dialog", { name: "build-box is connected" })).toBeTruthy()
  })

  it("says a refused token under the token, with focus there, until the token changes", async () => {
    const { requests } = await renderPage()
    await openListen()
    type(hosts()[0], "box.lan")
    type(token(), "wrong-token")
    await connect()
    expect(requests.length).toBe(1)
    const field = token()
    expect(document.activeElement).toBe(field)
    expect(field.getAttribute("aria-invalid")).toBe("true")
    const error = document.getElementById(field.getAttribute("aria-describedby")!)!
    expect(error.textContent).toBe("The machine refused the token. Check that it's the pairing token the command printed.")
    // The address is not what is wrong.
    expect(within(dialog().getByRole("group", { name: "Address" })).queryByRole("alert")).toBeNull()
    expect(hosts()[0].getAttribute("aria-invalid")).toBeNull()
    type(field, TOKEN)
    expect(dialog().queryByText(/refused the token/)).toBeNull()
    await connect()
    expect(screen.getByRole("dialog", { name: "box is connected" })).toBeTruthy()
  })

  it("says a taken name under the name, with focus there, until the name changes", async () => {
    const { requests } = await renderPage()
    await openListen()
    const name = () => dialog().getByRole<HTMLInputElement>("textbox", { name: "Name (optional)" })
    type(name(), "devbox")
    type(hosts()[0], "build-box.lan")
    type(token(), TOKEN)
    await connect()
    expect(document.activeElement).toBe(name())
    expect(name().getAttribute("aria-invalid")).toBe("true")
    expect(dialog().getByRole("alert").textContent).toBe(
      "The name is taken by another of your devices or workers. Enter another name.",
    )
    expect(within(dialog().getByRole("group", { name: "Address" })).queryByRole("alert")).toBeNull()
    type(name(), "devbox-2")
    expect(dialog().queryByText(/name is taken/)).toBeNull()
    await connect()
    expect(requests.map((r) => r.name)).toEqual(["devbox", "devbox-2"])
    expect(screen.getByRole("dialog", { name: "devbox-2 is connected" })).toBeTruthy()
  })

  it("forgets the last try's problems when the role changes", async () => {
    await renderPage()
    await openListen()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    type(hosts()[0], "refused.lan")
    type(hosts()[1], "refused.lan")
    type(token(), TOKEN)
    await connect()
    expect(dialog().getAllByText(/Couldn't reach the machine/).length).toBe(2)
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Device/ }))
    expect(dialog().queryByText(/Couldn't reach the machine/)).toBeNull()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    expect(dialog().queryByText(/Couldn't reach the machine/)).toBeNull()
    // No field problems either before the next press.
    type(hosts()[1], "")
    expect(dialog().queryByText("Enter the machine's host name or IP address.")).toBeNull()
  })

  it("connects once for two presses before the busy state shows", async () => {
    const { requests } = await renderPage()
    await openListen()
    type(hosts()[0], "box.lan")
    type(token(), TOKEN)
    const field = token()
    await act(async () => {
      for (let i = 0; i < 2; i++) field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })
    await advance(10)
    expect(requests.length).toBe(1)
  })

  it("says the machine didn't answer in time, staying busy meanwhile", async () => {
    await renderPage()
    await openListen()
    type(hosts()[0], "timeout.lan")
    type(token(), TOKEN)
    await connect()
    const button = dialog().getByRole("button", { name: "Connect" })
    expect(button.getAttribute("aria-busy")).toBe("true")
    // A second press while busy sends nothing more.
    fireEvent.click(button)
    expect(hosts()[0].closest("fieldset")?.disabled).toBe(true)
    await advance(MOCK_DIAL_TIMEOUT_MS)
    expect(dialog().getByText("The machine didn't answer in time.")).toBeTruthy()
    expect(dialog().getByRole("button", { name: "Connect" }).getAttribute("aria-busy")).toBeNull()
  })

  it("says so for a problem this client doesn't know", async () => {
    await renderPage({ connect: () => Promise.resolve({ daemon: { id: "", name: "", problem: "unknown", detail: "" } }) })
    await openListen()
    type(hosts()[0], "box.lan")
    type(token(), TOKEN)
    await connect()
    expect(dialog().getByText("Couldn't connect to the machine.")).toBeTruthy()
  })

  it("pairs both roles where it can, then retries only the failed one at its own address with the same token", async () => {
    const { requests } = await renderPage()
    await openListen()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    type(hosts()[0], "build-box.lan")
    type(hosts()[1], "refused.lan")
    type(token(), TOKEN)
    await connect()
    expect(requests[0]).toEqual({
      role: "both",
      name: "",
      pairingToken: TOKEN,
      daemonAddress: "http://build-box.lan:28286",
      workerAddress: "http://refused.lan:28287",
    })
    // The device is done: no fields of its own any more, and the role can't change.
    expect(dialog().getByText("Device build-box is connected.")).toBeTruthy()
    expect(dialog().queryByRole("group", { name: "Device address" })).toBeNull()
    expect(roleChoice().getByRole("radio", { name: /^Both/ }).closest("fieldset")?.disabled).toBe(true)
    expect(directionChoice().getByRole("radio", { name: /^Device connects/ }).closest("fieldset")?.disabled).toBe(true)
    const worker = within(dialog().getByRole("group", { name: "Worker address" }))
    expect(worker.getByRole("alert").textContent).toContain("Couldn't reach the machine at this address.")
    // Cancel says Close now: something joined.
    expect(dialog().queryByRole("button", { name: "Cancel" })).toBeNull()

    type(hosts()[0], "build-box.lan")
    await connect()
    expect(requests[1]).toEqual({
      role: "worker",
      name: "",
      pairingToken: TOKEN,
      workerAddress: "http://build-box.lan:28287",
    })
    expect(screen.getByRole("dialog", { name: "build-box is connected" })).toBeTruthy()
    expect(dialog().getByText("Worker build-box joined too.")).toBeTruthy()
  })

  it("keeps the name open while a role is left, for a name the other role's identity has", async () => {
    const { requests } = await renderPage()
    await openListen()
    fireEvent.click(roleChoice().getByRole("radio", { name: /^Both/ }))
    // devbox is a device's and a worker's name already; "solo" neither.
    type(dialog().getByRole("textbox", { name: "Name (optional)" }), "solo")
    type(hosts()[0], "build-box.lan")
    type(hosts()[1], "taken.lan")
    type(token(), TOKEN)
    await connect()
    expect(dialog().getByText("Device solo is connected.")).toBeTruthy()
    expect(dialog().getByText("The name is taken by another of your devices or workers. Enter another name.")).toBeTruthy()
    const name = dialog().getByRole<HTMLInputElement>("textbox", { name: "Name (optional)" })
    expect(name.disabled).toBe(false)
    type(name, "solo-worker")
    type(hosts()[0], "build-box.lan")
    await connect()
    expect(requests[1]).toMatchObject({ role: "worker", name: "solo-worker" })
    expect(dialog().getByText("Worker solo-worker joined too.")).toBeTruthy()
  })

  it("says a role joined but isn't connected yet, and why", async () => {
    await renderPage()
    await openListen()
    type(hosts()[0], "nolink.lan")
    type(token(), TOKEN)
    await connect()
    expect(screen.getByRole("dialog", { name: "nolink joined" })).toBeTruthy()
    expect(
      dialog().getByText(
        "The server couldn't connect to it yet and keeps trying; Devices shows how it goes. The machine didn't answer in time.",
      ),
    ).toBeTruthy()
  })

  it("says why connecting failed outright", async () => {
    await renderPage({ connect: () => Promise.reject(new ApiError("unavailable", "down")) })
    await openListen()
    type(hosts()[0], "box.lan")
    type(token(), TOKEN)
    await connect()
    expect(dialog().getByRole("alert").textContent).toBe("Couldn't connect: Can't reach the server. Try again.")
  })

  describe("rejoining", () => {
    const openRejoin = async (name: string, kind: "device" | "worker") => {
      fireEvent.pointerDown(screen.getByRole("button", { name: `Actions for ${kind} ${name}` }), { button: 0, ctrlKey: false })
      await advance(0)
      fireEvent.click(screen.getByRole("menuitem", { name: "Rejoin" }))
      await advance(10)
    }

    it("starts in listen mode at the identity's address, with --force, and replaces it", async () => {
      const { requests, state } = await renderPage({ version: () => Promise.resolve("v0.3.0") })
      await openRejoin("lab-nas", "device")
      expect(screen.getByRole("dialog", { name: "Rejoin lab-nas" })).toBeTruthy()
      expect(directionChoice().getByRole("radio", { name: "Server connects to the device" })).toHaveProperty("checked", true)
      expect(roleChoice().getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual(["daemon"])
      expect(dialog().queryByRole("textbox", { name: "Name (optional)" })).toBeNull()
      expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --force &&")
      expect(dialog().getByText(/Run it on the machine that was lab-nas/)).toBeTruthy()
      expect(dialog().getByRole("combobox", { name: "Scheme" }).textContent).toBe("http")
      expect(hosts()[0].value).toBe("192.168.1.40")
      expect(ports()[0].value).toBe("28286")
      type(hosts()[0], "lab-nas.lan")
      await chooseScheme("https")
      type(token(), TOKEN)
      await connect()
      expect(requests).toEqual([
        { role: "daemon", name: "", pairingToken: TOKEN, daemonAddress: "https://lab-nas.lan", replaceId: "device-lab-nas" },
      ])
      expect(screen.getByRole("dialog", { name: "lab-nas rejoined and is connected" })).toBeTruthy()
      expect(state.devices.filter((d) => d.name === "lab-nas").map((d) => d.deviceId)).not.toContain("device-lab-nas")
    })

    it("listens on the identity's own port when it was dialed over http, and keeps a proxy's address as it is", async () => {
      const state = seedState(NOW)
      addListenDemo(state, NOW)
      state.devices.find((d) => d.deviceId === "device-lab-nas")!.listen!.address = "http://192.168.1.40:28290"
      state.workers.find((w) => w.workerId === "worker-lab-nas")!.listen!.address = "https://nas.example.com"
      await renderPage({ state, version: () => Promise.resolve("v0.3.0") })
      await openRejoin("lab-nas", "device")
      expect(dialog().getByRole<HTMLInputElement>("textbox", { name: "Listen port" }).value).toBe("28290")
      expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --daemon-listen 28290 --force &&")
      // The address follows the listen port.
      expect(ports()[0].value).toBe("28290")
      type(dialog().getByRole("textbox", { name: "Listen port" }), "28291")
      expect(ports()[0].value).toBe("28291")
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
      await advance(500)

      await openRejoin("lab-nas", "worker")
      expect(dialog().getByRole<HTMLInputElement>("textbox", { name: "Listen port" }).value).toBe("28287")
      expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role worker --force &&")
      expect(dialog().getByRole("combobox", { name: "Scheme" }).textContent).toBe("https")
      expect([hosts()[0].value, ports()[0].value]).toEqual(["nas.example.com", ""])
    })

    it("starts with every interface, even after an earlier dialog listened on this machine only", async () => {
      await renderPage({ version: () => Promise.resolve("v0.3.0") })
      await openListen()
      fireEvent.click(dialog().getByRole("checkbox", { name: "Listen on this machine only (127.0.0.1)" }))
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
      await advance(500)
      await openRejoin("lab-nas", "device")
      expect(dialog().getByRole("checkbox", { name: "Listen on this machine only (127.0.0.1)" }).getAttribute("aria-checked")).toBe("false")
      expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --force &&")
      fireEvent.click(dialog().getByRole("checkbox", { name: "Listen on this machine only (127.0.0.1)" }))
      expect(command()!.split("\n").at(-2)).toBe("  ~/.local/bin/circus join --listen --role daemon --daemon-listen 127.0.0.1:28286 --force &&")
    })

    it("rejoins a worker as a worker", async () => {
      const { requests } = await renderPage()
      await openRejoin("lab-nas", "worker")
      expect(roleChoice().getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual(["worker"])
      expect(command()).toBe(" task cli -- join --listen --role worker --force")
      type(hosts()[0], "lab-nas.lan")
      type(token(), TOKEN)
      await connect()
      expect(requests[0]).toMatchObject({ role: "worker", replaceId: "worker-lab-nas", workerAddress: "http://lab-nas.lan:28287" })
      expect(screen.getByRole("dialog", { name: "lab-nas rejoined and is connected" })).toBeTruthy()
    })

    it("starts a dialing identity's rejoin dialing, and can switch it to listen mode", async () => {
      const { requests } = await renderPage()
      await openRejoin("eric-win", "device")
      expect(directionChoice().getByRole("radio", { name: "Device connects to the server" })).toHaveProperty("checked", true)
      fireEvent.click(directionChoice().getByRole("radio", { name: "Server connects to the device" }))
      await advance(10)
      expect(hosts()[0].value).toBe("")
      type(hosts()[0], "win.lan")
      type(token(), TOKEN)
      await connect()
      expect(requests[0]).toMatchObject({ role: "daemon", replaceId: "device-eric-win" })
      expect(screen.getByRole("dialog", { name: "eric-win rejoined and is connected" })).toBeTruthy()
    })

    it("says so when the identity came back online meanwhile", async () => {
      await renderPage({ connect: () => Promise.reject(new ApiError("failed_precondition", "online")) })
      await openRejoin("lab-nas", "device")
      type(token(), TOKEN)
      await connect()
      expect(dialog().getByRole("alert").textContent).toBe("lab-nas is online again. Rejoin it once it's offline.")
    })
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderPage()
    await chooseAdd("添加设备", "添加")
    fireEvent.click(within(dialog().getByRole("group", { name: "连接方式" })).getByRole("radio", { name: "服务器连接设备" }))
    await advance(10)
    expect(dialog().getByText("在机器上运行")).toBeTruthy()
    expect(dialog().getByRole("textbox", { name: "监听端口" })).toBeTruthy()
    fireEvent.click(dialog().getByRole("checkbox", { name: "只监听本机（127.0.0.1）" }))
    expect(command()).toBe(" task cli -- join --listen --role daemon --daemon-listen 127.0.0.1:28286 &&\n  task cli -- daemon")
    type(dialog().getByRole("textbox", { name: "主机" }), "refused.lan")
    type(dialog().getByRole("textbox", { name: "配对令牌" }), TOKEN)
    fireEvent.click(dialog().getByRole("button", { name: "连接" }))
    await advance(10)
    expect(dialog().getByText("无法通过这个地址连接到该机器。请检查主机和端口，并确认 circus 正在该机器上运行。")).toBeTruthy()
  })
})
