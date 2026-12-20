import { vi } from "vitest"

import type { AppearanceTarget } from "@/settings/appearance"

/** A root element and a system dark preference, as plain objects. */
export function fakeTarget(systemDark = false) {
  const props = new Map<string, string>()
  const classes = new Set<string>()
  const media = new EventTarget()
  const dark = Object.assign(media, { matches: systemDark })
  const target = {
    style: {
      setProperty: (name: string, value: string) => void props.set(name, value),
      removeProperty: (name: string) => {
        const old = props.get(name) ?? ""
        props.delete(name)
        return old
      },
    },
    classList: {
      toggle: (name: string, on?: boolean) => {
        if (on ?? !classes.has(name)) classes.add(name)
        else classes.delete(name)
        return classes.has(name)
      },
    },
    systemDark: dark,
    setLanguage: vi.fn(),
  } satisfies AppearanceTarget
  return {
    target,
    props,
    isDark: () => classes.has("dark"),
    /** The system switches between light and dark. */
    setSystemDark: (on: boolean) => {
      dark.matches = on
      media.dispatchEvent(new Event("change"))
    },
  }
}
