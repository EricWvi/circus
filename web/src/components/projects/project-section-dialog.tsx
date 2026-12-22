import { useEffect, useLayoutEffect, useRef, type FormEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { SettingProblem } from "@/components/setting-row"
import { Button } from "@/components/ui/button"
import {
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import { projectErrorMessage } from "@/lib/location-form"

import { busyClass } from "./busy"
import { PickerFrameContext } from "./picker-frame"
import type { ProjectSection } from "./use-project-section"

/** Moves focus to `button`, with a ring only for the keyboard. */
const focus = (button: HTMLButtonElement | null) =>
  button?.focus({ focusVisible: lastInputWasKeyboard() } as FocusOptions)

/**
 * The dialog that edits a part of a project's settings saved with the
 * project's version (the locations, the setup script): the fields, then
 * whatever the last save said (`problem`, or that the project was changed
 * elsewhere, with a button that starts the fields over from the project as
 * it is now), then Cancel and Save. Save with nothing changed only closes;
 * a save that goes through closes it. It can't be closed while saving.
 *
 * With `keepsSize`, the dialog stays as tall as it is when the notices of a
 * save appear: they take their room from the fields, which must be able to
 * give some up (an editor that scrolls).
 *
 * Mount it afresh for each opening, so that the section starts from the
 * project as it is when the dialog opens.
 */
export function ProjectSectionDialog({
  section,
  title,
  description,
  onSubmit,
  onClose,
  onOpenAutoFocus,
  onCloseAutoFocus,
  problem,
  keepsSize = false,
  className,
  children,
}: {
  section: ProjectSection
  title: string
  description: ReactNode
  /** Called when there is something to save. */
  onSubmit: () => void
  onClose: () => void
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
  /** Why the save was refused, when no field says it. */
  problem?: string | null
  keepsSize?: boolean
  className?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const { dirty, stale, saving, canSave, reloading, reloadError, reloads } = section
  const saveButton = useRef<HTMLButtonElement>(null)
  // Folder pickers center on the dialog rather than on their path field.
  const panel = useRef<HTMLDivElement>(null)

  const body = useRef<HTMLDivElement>(null)
  const notices = useRef<HTMLDivElement>(null)
  const noticed = Boolean(problem) || stale
  // Holds the body at the height it has without the notices, while they show.
  useLayoutEffect(() => {
    const box = body.current
    if (!keepsSize || !noticed || !box || !notices.current) return
    notices.current.style.display = "none"
    const { height } = getComputedStyle(box)
    notices.current.style.display = ""
    box.style.height = height
    return () => {
      box.style.height = ""
    }
  }, [keepsSize, noticed])

  // A reload takes the Reload button away: focus it had goes to Save.
  useEffect(() => {
    if (reloads === 0) return
    const active = document.activeElement
    if (active === null || active === document.body || active.matches('[role="dialog"]')) focus(saveButton.current)
  }, [reloads])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!dirty && !stale) return onClose()
    // Save stays focusable while it can't be used, so Enter can land here.
    if (canSave) onSubmit()
  }
  const keepOpen = (event: Event) => {
    if (saving) event.preventDefault()
  }

  return (
    <DialogContent
      ref={panel}
      showCloseButton={false}
      onOpenAutoFocus={onOpenAutoFocus}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={keepOpen}
      onInteractOutside={keepOpen}
      className={cn("sm:max-w-2xl", className)}
    >
      <PickerFrameContext.Provider value={panel}>
        <DialogForm onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogBody ref={body}>
            {children}
            {noticed && (
              <div ref={notices} className="flex flex-col gap-4">
                {problem && <SettingProblem>{problem}</SettingProblem>}
                {stale && (
                  <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                    <span className="text-destructive">{t("projects.changedElsewhere")}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-disabled={reloading || undefined}
                      className={busyClass}
                      onClick={() => {
                        if (!reloading) void section.reload()
                      }}
                    >
                      {reloading && <Spinner aria-hidden />}
                      {t(dirty ? "projects.discardAndReload" : "projects.reload")}
                    </Button>
                    {reloadError !== null && <SettingProblem>{projectErrorMessage(reloadError)}</SettingProblem>}
                  </div>
                )}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={saving}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            {/* Unavailable while saving or reloading, but still focusable, so
                focus stays put; a refused save disables it for real. */}
            <Button
              ref={saveButton}
              type="submit"
              disabled={stale}
              aria-disabled={(dirty && !canSave) || undefined}
              className={busyClass}
            >
              {saving && <Spinner aria-label={t("common.saving")} />}
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogForm>
      </PickerFrameContext.Provider>
    </DialogContent>
  )
}
