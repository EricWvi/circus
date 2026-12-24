import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { PageSidebarToggle } from "@/components/page-title"

/** A main-area page with no header bar: only the drawer's toggle, on a phone, where a title's would be. */
export function BarePage({ children }: { children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pt-8">
        <PageSidebarToggle />
      </div>
      {children}
    </div>
  )
}

export function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <BarePage>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
        <p className="text-sm text-muted-foreground select-text">{t("errors.pageLoadFailed")}</p>
        <Button variant="outline" onClick={onRetry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    </BarePage>
  )
}
