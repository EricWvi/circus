// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { DEVICES_LIVE_INTERVAL_MS } from "@/api/hooks"
import { addListenDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { deviceRow, workerRow } from "@/test/machines"
import { advance, renderWithBackend } from "@/test/render"

import { DevicesPage } from "./devices-page"

const NOW = Date.parse("2026-11-17T12:00:00Z")

/** The devices page on the demo data with the listen demo; `setDialAddress` stands in for the mock's. */
async function renderDevices({
  state = seedState(NOW),
  setDialAddress,
  listDevices,
}: {
  state?: MockState
  setDialAddress?: CircusClient["machines"]["setDialAddress"]
  listDevices?: (real: CircusClient["machines"]["listDevices"]) => CircusClient["machines"]["listDevices"]
} = {}) {
  addListenDemo(state, NOW)
  const sent: unknown[] = []
  const router = createMemoryRouter(
    [{ path: "/devices", element: <SidebarProvider><DevicesPage /></SidebarProvider> }],
    { initialEntries: ["/devices"] },
  )
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    machines: {
      ...client.machines,
      listDevices: listDevices ? listDevices(client.machines.listDevices) : client.machines.listDevices,
      setDialAddress: (req) => {
        sent.push(structuredClone(req))
        return (setDialAddress ?? client.machines.setDialAddress)(req)
      },
    },
  })
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, sent }
}

/** A row's dial address line, if it has one. */
const addressLine = (row: HTMLElement) => row.querySelector<HTMLElement>("[data-dial-address]")

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("listen-mode machines on the devices page", () => {
  it("show the address the server dials, and nothing for those that dial it", async () => {
    await renderDevices()
    const builder = addressLine(deviceRow("palace-builder"))!
    expect(builder.textContent).toBe("Addresshttp://palace-builder.lan:28286")
    // Online: no problem shown.
    expect(within(builder).queryByText("Unreachable")).toBeNull()
    expect(addressLine(deviceRow("devbox"))).toBeNull()
    expect(addressLine(workerRow("devbox"))).toBeNull()
    expect(addressLine(workerRow("lab-nas"))!.textContent).toContain("http://192.168.1.40:28287")
  })

  it("say why the last dial failed while offline, with what to do and the error text on focus", async () => {
    await renderDevices()
    const reason = within(addressLine(deviceRow("lab-nas"))!).getByLabelText("Unreachable. Show why")
    expect(reason.textContent).toBe("Unreachable")
    // Keyboard focus: a tooltip opens on focus only in keyboard navigation.
    fireEvent.keyDown(document.body, { key: "Tab" })
    act(() => reason.focus())
    await advance(0)
    const tip = screen.getByRole("tooltip")
    expect(tip.textContent).toContain("Couldn't reach the machine at this address.")
    expect(tip.textContent).toContain("dial tcp 192.168.1.40:28286: connect: no route to host")
    act(() => reason.blur())
    await advance(500)

    const refused = within(addressLine(workerRow("lab-nas"))!).getByLabelText("Token refused. Show why")
    act(() => refused.focus())
    await advance(0)
    expect(screen.getByRole("tooltip").textContent).toContain("The machine may have joined again since. Rejoin it to pair it anew.")
    fireEvent.pointerDown(document.body, { pointerType: "mouse" })
  })

  it("leave a problem out while the identity is online", async () => {
    const state = seedState(NOW)
    state.devices.find((d) => d.name === "palace-builder")!.listen = { address: "https://pb:1", problem: "busy", detail: "" }
    await renderDevices({ state })
    expect(within(addressLine(deviceRow("palace-builder"))!).queryByText("Held by another server")).toBeNull()
  })

  it("change the address in place: checked before it is sent, then shown, with focus back on Edit", async () => {
    const { sent } = await renderDevices()
    const row = deviceRow("lab-nas")
    const edit = within(row).getByRole("button", { name: "Edit the address of device lab-nas" })
    fireEvent.click(edit)
    await advance(0)
    const input = within(row).getByRole<HTMLInputElement>("textbox", { name: "Address of device lab-nas" })
    expect(input.value).toBe("http://192.168.1.40:28286")
    expect(document.activeElement).toBe(input)
    // Plain http to another machine: the token travels in clear text.
    expect(within(row).getByText(/With http, tokens travel in clear text/)).toBeTruthy()

    fireEvent.change(input, { target: { value: "https://lab-nas.lan/circus" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await advance(10)
    expect(sent).toEqual([])
    expect(within(row).getByRole("alert").textContent).toBe(
      "Leave out the path, query (?) and fragment (#): the server adds its own paths.",
    )
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(within(row).queryByText(/clear text/)).toBeNull()

    fireEvent.change(input, { target: { value: " https://lab-nas.lan:28286 " } })
    expect(within(row).queryByRole("alert")).toBeNull()
    fireEvent.click(within(row).getByRole("button", { name: "Save" }))
    await advance(10)
    expect(sent).toEqual([{ deviceId: "device-lab-nas", address: "https://lab-nas.lan:28286" }])
    const line = addressLine(deviceRow("lab-nas"))!
    expect(line.textContent).toContain("https://lab-nas.lan:28286")
    expect(within(line).queryByRole("textbox")).toBeNull()
    // The mock dials the new address: the device comes online.
    expect(within(line).queryByText("Unreachable")).toBeNull()
    expect(document.activeElement).toBe(within(deviceRow("lab-nas")).getByRole("button", { name: "Edit the address of device lab-nas" }))
  })

  it("cancel an edit with Escape, sending nothing", async () => {
    const { sent } = await renderDevices()
    const row = workerRow("lab-nas")
    fireEvent.click(within(row).getByRole("button", { name: "Edit the address of worker lab-nas" }))
    await advance(0)
    const input = within(row).getByRole("textbox", { name: "Address of worker lab-nas" })
    fireEvent.change(input, { target: { value: "https://x" } })
    fireEvent.keyDown(input, { key: "Escape" })
    await advance(0)
    expect(sent).toEqual([])
    expect(addressLine(workerRow("lab-nas"))!.textContent).toContain("http://192.168.1.40:28287")
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Edit the address of worker lab-nas" }))
  })

  it("keep the editor open with the reason when the change fails", async () => {
    const { sent } = await renderDevices({ setDialAddress: () => Promise.reject(new ApiError("unavailable", "down")) })
    const row = workerRow("lab-nas")
    fireEvent.click(within(row).getByRole("button", { name: "Edit the address of worker lab-nas" }))
    await advance(0)
    const input = within(row).getByRole("textbox", { name: "Address of worker lab-nas" })
    fireEvent.change(input, { target: { value: "https://lab-nas.lan:28287" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await advance(10)
    expect(sent).toEqual([{ workerId: "worker-lab-nas", address: "https://lab-nas.lan:28287" }])
    expect(within(row).getByRole("alert").textContent).toBe("Couldn't change the address: Can't reach the server. Try again.")
    expect(within(row).getByRole("textbox", { name: "Address of worker lab-nas" })).toBeTruthy()
  })

  it("leave the list alone when an edit is cancelled while its save is under way", async () => {
    let finish = () => {}
    let hold = false
    await renderDevices({
      // Answers without changing anything on the server, once let go.
      setDialAddress: () => new Promise<void>((resolve) => (finish = resolve)),
      // Lists asked for while held never answer: what shows is the cache.
      listDevices: (real) => () => (hold ? new Promise(() => {}) : real()),
    })
    const row = deviceRow("lab-nas")
    fireEvent.click(within(row).getByRole("button", { name: "Edit the address of device lab-nas" }))
    await advance(0)
    const input = within(row).getByRole("textbox", { name: "Address of device lab-nas" })
    fireEvent.change(input, { target: { value: "https://lab-nas.lan:28286" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await advance(0)
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }))
    await advance(0)
    hold = true
    finish()
    await advance(10)
    expect(addressLine(deviceRow("lab-nas"))!.textContent).toContain("http://192.168.1.40:28286")
    expect(addressLine(deviceRow("lab-nas"))!.textContent).not.toContain("https://lab-nas.lan")
  })

  it("keep a list fetched before the change from putting the old address back", async () => {
    const held: (() => void)[] = []
    let hold = false
    await renderDevices({
      listDevices: (real) => () => {
        const answer = real()
        return hold ? new Promise((resolve) => held.push(() => resolve(answer))) : answer
      },
    })
    hold = true
    // A poll goes out and is held, answering with the old address.
    await advance(DEVICES_LIVE_INTERVAL_MS)
    expect(held.length).toBe(1)
    const row = deviceRow("lab-nas")
    fireEvent.click(within(row).getByRole("button", { name: "Edit the address of device lab-nas" }))
    await advance(0)
    const input = within(row).getByRole("textbox", { name: "Address of device lab-nas" })
    fireEvent.change(input, { target: { value: "https://lab-nas.lan:28286" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await advance(10)
    expect(addressLine(deviceRow("lab-nas"))!.textContent).toContain("https://lab-nas.lan:28286")
    // The old poll answers now: it was cancelled, so it changes nothing.
    held[0]()
    await advance(10)
    expect(addressLine(deviceRow("lab-nas"))!.textContent).toContain("https://lab-nas.lan:28286")
    hold = false
    for (const release of held.slice(1)) release()
    await advance(10)
    expect(addressLine(deviceRow("lab-nas"))!.textContent).toContain("https://lab-nas.lan:28286")
  })

  it("read in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderDevices()
    const line = addressLine(deviceRow("lab-nas"))!
    expect(line.textContent).toContain("地址")
    expect(within(line).getByLabelText("无法连接。查看原因")).toBeTruthy()
    expect(within(line).getByRole("button", { name: "编辑设备 lab-nas 的地址" })).toBeTruthy()
    expect(within(addressLine(workerRow("lab-nas"))!).getByText("令牌被拒绝")).toBeTruthy()
  })
})
