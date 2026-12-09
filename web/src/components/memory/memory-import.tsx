// Importing a device's native memory (what Claude Code kept on that machine
// for the repository) into a project's memory while that is empty: choose
// one of the project's locations, preview what its device has, confirm.

import { CircleAlertIcon, FileTextIcon, FileXIcon, HardDriveDownloadIcon, InfoIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { errorMessage } from "@/api/errors"
import { useDevices } from "@/api/hooks"
import { useImportMemory, useMemoryFile, usePreviewMemoryImport } from "@/api/memory-hooks"
import type { MemoryFile, MemoryImportFailure, MemoryImportPreview, Project, ProjectLocation } from "@/api/types"
import { DisabledReason } from "@/components/disabled-reason"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Spinner } from "@/components/ui/spinner"
import { MEMORY_INDEX, memoryEmptiness } from "@/lib/memory"
import { formatBinarySize, importFailureMessage, skipReasonKeys } from "@/lib/memory-import"

/** Where the dialog is: choosing, waiting for the device, showing what it found, importing. */
type Step =
  | { kind: "choose" }
  | { kind: "previewing"; location: ProjectLocation }
  | { kind: "preview"; location: ProjectLocation; preview: MemoryImportPreview }
  | { kind: "importing"; location: ProjectLocation; preview: MemoryImportPreview }
  | { kind: "failed"; location: ProjectLocation; failure: MemoryImportFailure }
  | { kind: "error"; location: ProjectLocation; message: string }

const locationPath = (l: ProjectLocation) => l.path || l.effectivePath

/**
 * The page's "Import from a device" button and its dialog. Enabled only
 * while memory is empty (no file but MEMORY.md, and that only headings
 * and blank lines) and the project has a location; otherwise disabled,
 * saying why. When the index can't be read, it is enabled and the
 * preview's `memory_empty` decides. The dialog can't be closed while an
 * import runs. `onImported` gets the device and how many files came in.
 */
export function MemoryImport({
  project,
  files,
  onImported,
}: {
  project: Project
  files: readonly MemoryFile[]
  onImported: (done: { device: string; count: number }) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const onlyIndex = files.length > 0 && files.every((f) => f.path === MEMORY_INDEX)
  const index = useMemoryFile({ projectId: project.projectId, path: MEMORY_INDEX }, { enabled: onlyIndex })
  // An index that can't be read leaves it to the preview, which reads memory itself.
  const unreadable = onlyIndex && index.isError && !index.data
  const emptiness = unreadable ? "empty" : memoryEmptiness(files, onlyIndex ? (index.data?.content ?? null) : null)
  const [busy, setBusy] = useState(false)

  let reason: string | null = null
  if (emptiness === "files") reason = t("memory.import.notEmptyFiles")
  else if (emptiness === "index") reason = t("memory.import.notEmptyIndex")
  else if (project.locations.length === 0) reason = t("memory.import.noLocations")
  const checking = emptiness === null

  return (
    <div className="flex flex-col items-end gap-1.5 sm:flex-row sm:items-center sm:justify-end sm:gap-3" data-memory-import>
      {reason !== null && (
        <p className="text-xs text-muted-foreground sm:text-right" data-memory-import-reason>
          {reason}
        </p>
      )}
      <DisabledReason reason={reason} className="shrink-0">
        <Button variant="outline" size="sm" disabled={reason !== null || checking} onClick={() => setOpen(true)}>
          {checking ? <Spinner aria-hidden /> : <HardDriveDownloadIcon aria-hidden />}
          {t("memory.import.action")}
        </Button>
      </DisabledReason>
      {/* Escape, a click outside and the close button all ask to close: not while importing. */}
      <Dialog open={open} onOpenChange={(next) => (next || !busy) && setOpen(next)}>
        <DialogContent className="gap-5 sm:max-w-2xl" showCloseButton={!busy} data-memory-import-dialog>
          {open && (
            <ImportFlow
              project={project}
              onBusy={setBusy}
              onClose={() => setOpen(false)}
              onImported={(done) => {
                setBusy(false)
                setOpen(false)
                onImported(done)
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The dialog's content: one step at a time, as `Step` has them. */
function ImportFlow({
  project,
  onBusy,
  onClose,
  onImported,
}: {
  project: Project
  /** Whether an import runs, during which the dialog stays open. */
  onBusy: (busy: boolean) => void
  onClose: () => void
  onImported: (done: { device: string; count: number }) => void
}) {
  const { t } = useTranslation()
  const devices = useDevices()
  const previewing = usePreviewMemoryImport(project.projectId)
  const importing = useImportMemory(project.projectId)
  // Until the user picks one: the last used location when its device is
  // online, else the first whose device is, else the first usable one.
  const [picked, setPicked] = useState<string | null>(null)
  const [step, setStep] = useState<Step>({ kind: "choose" })
  // Only the latest request's answer counts: going back or closing drops
  // the others, so an answer for a closed dialog never acts on a new one.
  const attempt = useRef(0)
  useEffect(
    () => () => {
      attempt.current++
      onBusy(false)
    },
    [onBusy],
  )
  const groupId = useId()

  const preview = async (location: ProjectLocation) => {
    const mine = ++attempt.current
    setStep({ kind: "previewing", location })
    try {
      const res = await previewing.mutateAsync(location.locationId)
      if (mine !== attempt.current) return
      setStep("preview" in res ? { kind: "preview", location, preview: res.preview } : { kind: "failed", location, failure: res.failure })
    } catch (error) {
      if (mine === attempt.current) setStep({ kind: "error", location, message: errorMessage(error) })
    }
  }

  const confirm = async (location: ProjectLocation, previewed: MemoryImportPreview) => {
    const mine = ++attempt.current
    setStep({ kind: "importing", location, preview: previewed })
    onBusy(true)
    try {
      const res = await importing.mutateAsync({
        locationId: location.locationId,
        expectedFingerprint: previewed.fingerprint,
        expectedHeadCommit: previewed.headCommit,
      })
      if (mine !== attempt.current) return
      onBusy(false)
      if ("commit" in res) onImported({ device: previewed.device, count: previewed.files.length })
      else setStep({ kind: "failed", location, failure: res.failure })
    } catch (error) {
      if (mine !== attempt.current) return
      onBusy(false)
      setStep({ kind: "error", location, message: errorMessage(error) })
    }
  }

  const back = () => {
    attempt.current++
    setStep({ kind: "choose" })
  }

  const online = (device: string) => devices.data?.find((d) => d.name === device)?.online
  const usable = project.locations.filter((l) => !l.deviceRevoked)
  const lastUsed = project.locations[project.lastUsedLocation]
  const fallback =
    [lastUsed, ...usable].find((l) => l && !l.deviceRevoked && online(l.device)) ?? usable.find((l) => l === lastUsed) ?? usable[0]
  const chosen = picked ?? fallback?.locationId ?? ""

  let body
  let footer
  switch (step.kind) {
    case "choose": {
      const location = project.locations.find((l) => l.locationId === chosen)
      body = (
        <RadioGroup value={chosen} onValueChange={setPicked} aria-label={t("memory.import.locations")} className="gap-1">
          {project.locations.map((l, i) => (
            <label
              key={l.locationId}
              htmlFor={`${groupId}-${i}`}
              className="flex min-w-0 cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-foreground/5 has-disabled:cursor-not-allowed has-disabled:opacity-60"
              data-import-location={l.locationId}
            >
              <RadioGroupItem id={`${groupId}-${i}`} value={l.locationId} disabled={l.deviceRevoked} className="mt-0.5" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {l.device}
                  {l.deviceRevoked ? (
                    <span className="text-xs font-normal text-muted-foreground">{t("memory.import.revoked")}</span>
                  ) : (
                    online(l.device) === false && <span className="text-xs font-normal text-muted-foreground">{t("memory.import.offline")}</span>
                  )}
                </span>
                <span className="font-mono text-xs [overflow-wrap:anywhere] text-muted-foreground">{locationPath(l)}</span>
              </span>
            </label>
          ))}
        </RadioGroup>
      )
      footer = (
        <>
          <Button variant="outline" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button disabled={!location} onClick={() => location && void preview(location)}>
            {t("memory.import.preview")}
          </Button>
        </>
      )
      break
    }
    case "previewing":
      body = (
        <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Spinner aria-hidden />
          {t("memory.import.reading", { device: step.location.device })}
        </p>
      )
      footer = (
        <Button variant="outline" onClick={back}>
          {t("memory.import.back")}
        </Button>
      )
      break
    case "preview":
    case "importing": {
      const { preview: p, location } = step
      const blocked = !p.memoryEmpty ? "memory_not_empty" : p.files.length === 0 ? "nothing_to_import" : null
      body = <PreviewView preview={p} blocked={blocked} />
      footer = (
        <>
          <Button variant="outline" onClick={back} disabled={step.kind === "importing"}>
            {t("memory.import.back")}
          </Button>
          <Button disabled={blocked !== null || step.kind === "importing"} onClick={() => void confirm(location, p)} data-import-confirm>
            {step.kind === "importing" && <Spinner aria-hidden />}
            {t("memory.import.confirm", { count: p.files.length })}
          </Button>
        </>
      )
      break
    }
    case "failed": {
      const { failure, location } = step
      const changed = failure.code === "changed"
      // Trying the same location again can't help: it is gone, or memory isn't empty.
      const backOnly = failure.code === "location_not_in_project" || failure.code === "memory_not_empty"
      body = (
        <div role="alert" className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm" data-import-failure={failure.code}>
          <p className="flex items-start gap-2">
            <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            <span className="min-w-0 [overflow-wrap:anywhere]">{importFailureMessage(t, failure, location.device, locationPath(location))}</span>
          </p>
          {failure.nativeDir !== "" && (
            <p className="pl-6 text-xs text-muted-foreground">
              {t("memory.import.nativeDir")} <span className="font-mono [overflow-wrap:anywhere]">{failure.nativeDir}</span>
            </p>
          )}
        </div>
      )
      footer = (
        <>
          <Button variant={backOnly ? "default" : "outline"} onClick={back}>
            {t("memory.import.back")}
          </Button>
          {!backOnly && <Button onClick={() => void preview(location)}>{changed ? t("memory.import.previewAgain") : t("common.tryAgain")}</Button>}
        </>
      )
      break
    }
    case "error":
      body = (
        <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
          <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
          {step.message}
        </p>
      )
      footer = (
        <>
          <Button variant="outline" onClick={back}>
            {t("memory.import.back")}
          </Button>
          <Button onClick={() => void preview(step.location)}>{t("common.tryAgain")}</Button>
        </>
      )
      break
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("memory.import.title")}</DialogTitle>
        <DialogDescription>{step.kind === "choose" ? t("memory.import.chooseDescription") : t("memory.import.description")}</DialogDescription>
      </DialogHeader>
      <div className="flex max-h-[60vh] min-w-0 flex-col gap-4 overflow-y-auto">{body}</div>
      <DialogFooter>{footer}</DialogFooter>
    </>
  )
}

/** What the device has: where it was read, the files that would come in, those left out and why. */
function PreviewView({ preview: p, blocked }: { preview: MemoryImportPreview; blocked: "memory_not_empty" | "nothing_to_import" | null }) {
  const { t } = useTranslation()
  const replacesIndex = p.files.some((f) => f.name === MEMORY_INDEX)
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" data-import-source>
        <dt className="text-muted-foreground">{t("memory.import.device")}</dt>
        <dd className="[overflow-wrap:anywhere]">{p.device}</dd>
        <dt className="text-muted-foreground">{t("memory.import.location")}</dt>
        <dd className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">{p.locationPath}</dd>
        <dt className="text-muted-foreground">{t("memory.import.nativeDirShort")}</dt>
        <dd className="font-mono text-xs leading-5 [overflow-wrap:anywhere]" data-import-native-dir>
          {p.nativeDir}
        </dd>
        <dt className="text-muted-foreground">{t("memory.import.projectMemory")}</dt>
        <dd data-import-memory-empty={p.memoryEmpty}>{p.memoryEmpty ? t("memory.import.memoryEmpty") : t("memory.import.memoryNotEmpty")}</dd>
      </dl>
      {blocked !== null && (
        <p role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm" data-import-blocked={blocked}>
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span className="min-w-0">{t(blocked === "memory_not_empty" ? "memory.import.failure.memoryNotEmpty" : "memory.import.failure.nothingToImport")}</span>
        </p>
      )}
      {p.files.length > 0 && (
        <section className="flex flex-col gap-2" aria-label={t("memory.import.filesTitle", { count: p.files.length })}>
          <h3 className="text-sm font-medium">{t("memory.import.filesTitle", { count: p.files.length })}</h3>
          {replacesIndex && (
            <p role="note" className="flex items-start gap-2 text-sm text-muted-foreground" data-import-replaces-index>
              <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0">{t("memory.import.replacesIndex")}</span>
            </p>
          )}
          <ul className="flex flex-col divide-y rounded-lg border">
            {p.files.map((f) => (
              <li key={f.name} className="flex min-w-0 items-center gap-3 px-3 py-1.5 text-sm" data-import-file={f.name}>
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{f.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatBinarySize(f.sizeBytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {p.skipped.length > 0 && (
        <section className="flex flex-col gap-2" aria-label={t("memory.import.skippedTitle", { count: p.skipped.length })}>
          <h3 className="text-sm font-medium">{t("memory.import.skippedTitle", { count: p.skipped.length })}</h3>
          <ul className="flex flex-col divide-y rounded-lg border">
            {p.skipped.map((f, i) => (
              <li key={`${f.name}:${i}`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm" data-import-skipped={f.name}>
                <FileXIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{f.name}</span>
                <span className="min-w-0 text-xs text-muted-foreground">{t(skipReasonKeys[f.reason])}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
