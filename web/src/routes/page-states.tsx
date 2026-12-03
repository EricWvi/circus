import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { SectionToggle } from "@/components/nav/section-toggle"

/** A main-area page with only the sidebar trigger in its header. */
export function BarePage({ children }: { children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center border-b px-3">
        <SectionToggle />
      </header>
      {children}
    </div>
  )
}

export function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <BarePage>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
        <p className="text-sm text-muted-foreground">{t("errors.pageLoadFailed")}</p>
        <Button variant="outline" onClick={onRetry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    </BarePage>
  )
}
