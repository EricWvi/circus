// What a session's attachment offers besides opening it: choosing one of
// its versions, and saving a version as a new Library item (under its own
// name or another, any number of times).

import { CheckIcon, ChevronDownIcon } from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useSaveAttachment } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { formatSize, LIBRARY_PATH } from "@/lib/library"
import { checkItemName, spaceAfter } from "@/lib/library-text"
import { formatDateTime } from "@/lib/time"

import { Failure } from "./failure"

/** The version an attachment item shows, and the latest it has. */
const versionsOf = (item: LibraryItem) => ({
  version: item.version ?? 1,
  latest: item.latestVersion ?? item.version ?? 1,
})

/**
 * The version shown, as a menu of the attachment's versions (newest
 * first, each with its size and time); choosing one shows it.
 */
export function VersionMenu({ item, onChoose }: { item: LibraryItem; onChoose: (version: number) => void }) {
  const { t } = useTranslation()
  const { version, latest } = versionsOf(item)
  const versions = [...(item.versions ?? [])].reverse()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          // Its text gives way when the row is short; the chevron stays.
          className="flex max-w-full min-w-0 items-center gap-0.5 rounded-sm px-1 text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
          aria-label={t("attachments.versions.choose", { version, latest })}
          title={t("attachments.versions.of", { version, latest })}
          data-version-menu={version}
        >
          <span className="min-w-0 truncate">{t("attachments.versions.of", { version, latest })}</span>
          <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-56">
        <DropdownMenuRadioGroup value={String(version)} onValueChange={(v) => onChoose(Number(v))}>
          {versions.map((v) => (
            <DropdownMenuRadioItem key={v.version} value={String(v.version)} data-version={v.version}>
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="font-medium">
                  {v.version === latest
                    ? t("attachments.versions.latest", { version: v.version })
                    : t("attachments.versions.version", { version: v.version })}
                </span>
                <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                  {formatSize(v.sizeBytes)}
                  {t("library.panel.separator")}
                  {formatDateTime(v.createdAtUnixMs)}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Saves a version of an attachment (`version`; the item's when unset) to
 * the Library as a new item, named as the attachment unless another name
 * is typed. Once saved it says so, with a way to the Library. Each opening
 * starts afresh: its content mounts with it.
 */
export function SaveAttachmentDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  ...target
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
} & SaveTarget) {
  const [pending, setPending] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !pending) && onOpenChange(next)}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => pending && event.preventDefault()}
        onInteractOutside={(event) => pending && event.preventDefault()}
        data-save-attachment={target.attachment.itemId}
      >
        <SaveAttachmentForm {...target} onPending={setPending} />
      </DialogContent>
    </Dialog>
  )
}

interface SaveTarget {
  sessionId: string
  attachment: LibraryItem
  version?: number
}

function SaveAttachmentForm({
  sessionId,
  attachment,
  version,
  onPending,
}: SaveTarget & { onPending: (pending: boolean) => void }) {
  const { t } = useTranslation()
  const save = useSaveAttachment()
  const nameId = useId()
  const [name, setName] = useState(attachment.name)
  const [touched, setTouched] = useState(false)
  const shown = version ?? versionsOf(attachment).version
  const { latest } = versionsOf(attachment)
  const checked = checkItemName(name)
  const pending = save.isPending
  const saved = save.isSuccess ? t("attachments.save.saved", { name: save.data.name }) : null

  const submit = () => {
    setTouched(true)
    if (!checked.ok || pending) return
    onPending(true)
    save.mutate(
      {
        sessionId,
        attachmentId: attachment.itemId,
        version: shown,
        ...(checked.value === attachment.name ? {} : { name: checked.value }),
      },
      { onSettled: () => onPending(false) },
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("attachments.save.title")}</DialogTitle>
        <DialogDescription>
          {latest > 1 ? t("attachments.save.descriptionVersion", { version: shown }) : t("attachments.save.description")}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {save.isSuccess && saved ? (
          <p role="status" className="text-sm" data-saved={save.data.itemId}>
            {saved}
            {spaceAfter(saved)}
            <Link
              to={`${LIBRARY_PATH}?item=${encodeURIComponent(save.data.itemId)}`}
              className="rounded-sm underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {t("library.panel.showInLibrary")}
            </Link>
          </p>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
          >
            <Field>
              <FieldLabel htmlFor={nameId}>{t("library.items.nameLabel")}</FieldLabel>
              <Input
                id={nameId}
                autoComplete="off"
                value={name}
                disabled={pending}
                aria-invalid={touched && !checked.ok}
                onChange={(e) => setName(e.target.value)}
              />
              {touched && !checked.ok && <FieldError>{checked.problem}</FieldError>}
            </Field>
          </form>
        )}
        {save.isError && (
          <p role="alert" className="text-sm text-destructive">
            <Failure error={save.error} />
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {save.isSuccess ? (
          <DialogClose asChild>
            <Button>
              <CheckIcon />
              {t("attachments.save.done")}
            </Button>
          </DialogClose>
        ) : (
          <>
            <DialogClose asChild>
              <Button variant="outline" disabled={pending}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button disabled={pending} onClick={submit}>
              {pending && <Spinner aria-hidden />}
              {t("attachments.save.confirm")}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  )
}
