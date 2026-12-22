import { PencilIcon } from "lucide-react"
import type { ComponentProps, ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"

// Settings laid out as sections of rows: the user's settings and a
// project's. All of their spacing and text sizes are here and nowhere else;
// see docs/design/settings.md.

/**
 * A section of a settings page under its heading: `SettingRows`, or one
 * block that has no room in a row (a form of its own).
 */
export function SettingSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-6 pl-1">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  )
}

/** A section's rows, a line between them. */
export function SettingRows({ children }: { children: ReactNode }) {
  return <div className="flex flex-col divide-y">{children}</div>
}

/**
 * A setting as a row: its name and description on the left, its control
 * (and what it is set to) on the right; under it, a failure
 * (`SettingProblem`). `busy`: a change is being saved (a spinner by the
 * name). The only row of a section that already names it may go without a
 * `title`.
 */
export function SettingRow({
  title,
  description,
  descriptionId,
  busy = false,
  control,
  problem,
}: {
  title?: ReactNode
  description: ReactNode
  descriptionId: string
  busy?: boolean
  control: ReactNode
  problem?: ReactNode
}) {
  const { t } = useTranslation()
  return (
    // The first row sits under its heading like any other field.
    <div className="flex flex-col gap-2 py-4 first:pt-0">
      {/* Where the control has no room beside the text (on a phone), it goes
          under it. A row wraps by its items' sizes before they shrink, so on
          wider screens a control with a SettingValue starts at the size of a
          truncated one and grows up to its whole text: it truncates before
          it wraps. */}
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2 sm:gap-x-16">
        <div className="flex max-w-xl min-w-48 flex-1 flex-col gap-1">
          {title !== undefined && (
            <div className="flex items-center gap-2 text-sm font-medium">
              {title}
              {busy && <Spinner className="size-3 text-muted-foreground" aria-label={t("common.saving")} />}
            </div>
          )}
          <p id={descriptionId} className="text-sm text-muted-foreground">
            {description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 max-sm:shrink sm:has-data-setting-value:max-w-max sm:has-data-setting-value:min-w-0 sm:has-data-setting-value:grow sm:has-data-setting-value:basis-24">
          {control}
        </div>
      </div>
      {problem}
    </div>
  )
}

/** Why a setting wasn't saved, under its row (or beside a section's Save). */
export function SettingProblem({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" className="text-sm text-destructive">
      {children}
    </p>
  )
}

/**
 * What a setting edited in a dialog is set to, as its row's control, before
 * `SettingEditButton`. A long one truncates; `wide` leaves more room, for
 * one whose end matters (a URL).
 */
export function SettingValue({ wide = false, className, ...props }: { wide?: boolean } & ComponentProps<"span">) {
  return (
    <span
      data-setting-value
      className={cn("truncate text-sm text-muted-foreground select-text", wide ? "max-w-80" : "max-w-60", className)}
      {...props}
    />
  )
}

/** The pencil after a `SettingValue`, which opens the dialog that changes it. */
export function SettingEditButton({ label, ...props }: { label: string } & ComponentProps<typeof Button>) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="text-muted-foreground"
      aria-haspopup="dialog"
      aria-label={label}
      title={label}
      {...props}
    >
      <PencilIcon />
    </Button>
  )
}
