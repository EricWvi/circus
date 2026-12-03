import { useTranslation } from "react-i18next"

import { cn } from "@/lib/utils"

/** The product mark and name. Takes the surrounding text color. */
export function Brand({ className }: { className?: string }) {
  const { t } = useTranslation()
  return (
    <span className={cn("flex items-center gap-2", className)}>
      <BrandMark />
      <span className="text-sm font-semibold tracking-tight">{t("app.name")}</span>
    </span>
  )
}

/** The product mark alone. */
export function BrandMark({ className }: { className?: string }) {
  return <span className={cn("size-3 shrink-0 bg-current", className)} aria-hidden />
}
