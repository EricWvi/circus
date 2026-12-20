import { useState, type FormEvent } from "react"
import { useTranslation } from "react-i18next"

import { errorMessage } from "@/api/errors"
import { checkSessionTitle, type Checked } from "@/api/validation"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"

type RenameDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The name it has now; the input starts with it. */
  current: string
  save: (name: string) => Promise<unknown>
  /** Where focus goes once it has closed (the menu item that opened it is gone). */
  onCloseAutoFocus?: (event: Event) => void
}

/**
 * Renaming something in a dialog, like editing one's name in the settings:
 * the name is trimmed and checked before it is sent (`check`), an
 * unchanged one sends nothing and closes, and a refusal or a failed call
 * shows under the input (`failure` words it) with the dialog left open.
 * While the name is being saved the dialog can't be closed.
 */
export function RenameDialog({
  open,
  onOpenChange,
  current,
  save,
  onCloseAutoFocus,
  check,
  failure = errorMessage,
  title,
  description,
  label,
  placeholder,
}: RenameDialogProps & {
  check: (raw: string) => Checked
  failure?: (error: unknown) => string
  title: string
  description: string
  /** What the input names. */
  label: string
  placeholder?: string
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(current)
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // Each opening starts from the current name, with no problem shown.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setDraft(current)
      setProblem(null)
    }
  }

  const openChange = (next: boolean) => {
    if (!next && saving) return
    onOpenChange(next)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    if (draft.trim() === current) return onOpenChange(false)
    const checked = check(draft)
    if (!checked.ok) return setProblem(checked.problem)
    setProblem(null)
    setSaving(true)
    save(checked.value).then(
      () => {
        setSaving(false)
        onOpenChange(false)
      },
      (error: unknown) => {
        setSaving(false)
        setProblem(failure(error))
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={openChange}>
      <DialogContent showCloseButton={false} onCloseAutoFocus={onCloseAutoFocus} className="sm:max-w-md">
        <DialogForm onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <Input
              value={draft}
              aria-label={label}
              aria-invalid={problem !== null || undefined}
              placeholder={placeholder}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setDraft(event.target.value)
                setProblem(null)
              }}
            />
            {problem !== null && (
              <p role="alert" className="text-sm text-destructive select-text">
                {problem}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={saving}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              {saving && <Spinner aria-label={t("common.saving")} />}
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogForm>
      </DialogContent>
    </Dialog>
  )
}

/** A session's title, in a `RenameDialog`. */
export function RenameSessionDialog(props: RenameDialogProps) {
  const { t } = useTranslation()
  return (
    <RenameDialog
      {...props}
      check={checkSessionTitle}
      title={t("session.renameDialog.title")}
      description={t("session.renameDialog.description")}
      label={t("session.titleLabel")}
      placeholder={t("session.untitled")}
    />
  )
}
