import type { ReactNode } from "react"

import { useOpenFile } from "@/components/files/open-file"

import { FileName } from "./tool-file"

/**
 * The text of `label` with `name` in it (its last occurrence: where the
 * label's words put it) as the thing that opens the file at `path` (at
 * `line`, when the call names one); null where the file doesn't open
 * (outside a session's panel, as in an agent's dialog), or `name` isn't
 * there.
 */
export function useFileTitle(label: string, name: string, path: string, line?: number): ReactNode | null {
  const open = useOpenFile(path, line)
  const at = name === "" ? -1 : label.lastIndexOf(name)
  if (!open || at < 0) return null
  return (
    <>
      {label.slice(0, at)}
      <FileName text={name} open={open} />
      {label.slice(at + name.length)}
    </>
  )
}
