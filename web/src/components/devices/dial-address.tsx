import { PencilIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { checkDialAddress, dialAddressParts, isLoopbackHost } from "@/api/dial-address"
import { errorMessage } from "@/api/errors"
import { useSetDialAddress } from "@/api/hooks"
import type { ListenState } from "@/api/types"
import { InfoTip } from "@/components/info-tip"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { dialProblemMessage, dialProblemShort } from "@/lib/dial-problems"

/**
 * A listen-mode device's or worker's line on its card: the address the
 * server dials, a way to change it, and while it is offline why the last
 * dial failed (a few words; what to do and the server's error text on
 * hover or focus).
 */
export function DialAddress({
  kind,
  id,
  name,
  listen,
  online,
}: {
  kind: "device" | "worker"
  id: string
  name: string
  listen: ListenState
  online: boolean
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const editRef = useRef<HTMLButtonElement>(null)
  // Back on the Edit button once the editor closes, if focus was in it.
  const refocus = useRef(false)
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false
      editRef.current?.focus()
    }
  }, [editing])
  const close = (focusEdit: boolean) => {
    refocus.current = focusEdit
    setEditing(false)
  }
  return (
    <div className="col-span-3 col-start-2 flex min-w-0 flex-col gap-1 pt-0.5" data-dial-address>
      {editing ? (
        <AddressEditor kind={kind} id={id} name={name} address={listen.address} onClose={close} />
      ) : (
        <p className="flex h-6 min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t("devices.dial.address")}</span>
          <span className="min-w-0 truncate font-mono text-foreground/80 select-text" title={listen.address}>
            {listen.address}
          </span>
          <Button
            ref={editRef}
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-muted-foreground"
            aria-label={t(`devices.dial.editLabel.${kind}`, { name })}
            onClick={() => setEditing(true)}
          >
            <PencilIcon aria-hidden />
          </Button>
        </p>
      )}
      {!online && listen.problem && <DialProblemLine problem={listen.problem} detail={listen.detail} />}
    </div>
  )
}

/** Why the last dial failed, in a few words; the full sentence and the error text in a tooltip. */
function DialProblemLine({ problem, detail }: Required<Pick<ListenState, "problem" | "detail">>) {
  const { t } = useTranslation()
  const reason = dialProblemShort(problem)
  return (
    <InfoTip
      side="top"
      align="start"
      contentClassName="max-w-xs"
      content={
        <span className="flex flex-col gap-1">
          <span>{dialProblemMessage(problem)}</span>
          {problem === "rejected" && <span>{t("devices.dial.rejectedHint")}</span>}
          {detail && <span className="font-mono break-all opacity-80 select-text">{detail}</span>}
        </span>
      }
    >
      <span
        tabIndex={0}
        aria-label={t("devices.dial.problemLabel", { reason })}
        className="flex w-fit min-w-0 cursor-default items-center gap-1.5 rounded-sm text-xs text-destructive outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{reason}</span>
      </span>
    </InfoTip>
  )
}

/**
 * Edits the address in place: checked with the DialAddress rules when
 * saved, then sent. Enter saves, Escape cancels; a failure keeps the
 * editor open with its reason.
 */
function AddressEditor({
  kind,
  id,
  name,
  address,
  onClose,
}: {
  kind: "device" | "worker"
  id: string
  name: string
  address: string
  /** `focusEdit`: focus was in the editor, so it goes back to the Edit button. */
  onClose: (focusEdit: boolean) => void
}) {
  const { t } = useTranslation()
  const fieldId = useId()
  const set = useSetDialAddress({ kind, id })
  const [value, setValue] = useState(address)
  const [problem, setProblem] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // Cleared once the editor is cancelled or gone: a save still in flight
  // then leaves the list alone (it refetches and shows the server's truth).
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])
  const cancel = () => {
    open.current = false
    onClose(true)
  }
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  const parts = dialAddressParts(value)
  const clearText = parts?.scheme === "http" && !isLoopbackHost(parts.host)
  const save = () => {
    if (set.isPending) return
    const checked = checkDialAddress(value)
    if (!checked.ok) {
      setProblem(checked.problem)
      inputRef.current?.focus()
      return
    }
    setProblem(null)
    if (checked.value === address) {
      onClose(true)
      return
    }
    set.save(checked.value, { applies: () => open.current, onSaved: () => onClose(true) })
  }
  const failure = set.isError ? t("devices.dial.failed", { error: errorMessage(set.error) }) : null
  const shown = problem ?? failure
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          ref={inputRef}
          id={fieldId}
          value={value}
          aria-label={t(`devices.dial.inputLabel.${kind}`, { name })}
          aria-invalid={problem ? true : undefined}
          aria-describedby={shown ? `${fieldId}-error` : undefined}
          aria-busy={set.isPending || undefined}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="h-7 min-w-0 flex-1 basis-56 font-mono text-xs md:text-xs"
          onChange={(e) => {
            setValue(e.target.value)
            setProblem(null)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === "Enter") {
              e.preventDefault()
              save()
            } else if (e.key === "Escape") {
              e.preventDefault()
              e.stopPropagation()
              cancel()
            }
          }}
        />
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            aria-disabled={set.isPending || undefined}
            aria-busy={set.isPending || undefined}
            className="aria-busy:pointer-events-none"
            onClick={save}
          >
            {set.isPending && <Spinner aria-hidden role={undefined} aria-label={undefined} />}
            {t("common.save")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={cancel}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
      {shown && (
        <FieldError id={`${fieldId}-error`} className="text-xs">
          {shown}
        </FieldError>
      )}
      {clearText && (
        <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon className="mt-px size-3 shrink-0" aria-hidden />
          {t("devices.add.httpWarning")}
        </p>
      )}
    </div>
  )
}
