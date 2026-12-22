import { CheckIcon, CopyIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { COPY_DONE_MS, COPY_FAILED_MS, useCopy } from "@/hooks/use-copy"

/**
 * Copies `text` as it is. Shows a check for a moment once copied; when the
 * clipboard refuses, its tooltip opens to say so. Either is also announced.
 * `label` names it where "Copy" alone doesn't say what it copies.
 */
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(COPY_DONE_MS, COPY_FAILED_MS)
  // Radix closes a tooltip on press; a failed copy opens it again to say so.
  const [tipOpen, setTipOpen] = useState(false)
  const tip = state === "copied" ? t("common.copied") : state === "failed" ? t("common.copyFailed") : t("common.copy")
  return (
    <>
      <Tooltip open={tipOpen || state === "failed"} onOpenChange={setTipOpen}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label ?? t("common.copy")}
            data-copy={state}
            // Keeps a message's actions shown while the check or the error is up.
            data-copy-busy={state !== "idle" || undefined}
            onClick={() => void copy(text)}
          >
            {state === "copied" ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{tip}</TooltipContent>
      </Tooltip>
      <span className="sr-only" aria-live="polite">
        {state === "idle" ? "" : tip}
      </span>
    </>
  )
}
