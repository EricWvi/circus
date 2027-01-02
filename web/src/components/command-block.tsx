import { CheckIcon, CopyIcon } from "lucide-react"
import { Fragment, type Ref } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { useCopy } from "@/hooks/use-copy"
import { cn } from "@/lib/utils"

/**
 * Shell commands to copy, one per line. Lines too long for the block scroll
 * sideways inside it, never the page; or, `wrap`, break onto more lines
 * between words (one command to read whole, a path at its end).
 */
export function CommandBlock({
  command,
  className,
  wrap = false,
  copyRef,
}: {
  command: string
  className?: string
  wrap?: boolean
  /** The copy button, e.g. to move keyboard focus to it. */
  copyRef?: Ref<HTMLButtonElement>
}) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(2000)
  const copied = state === "copied"

  return (
    <div className={cn("flex min-w-0 items-start border bg-muted/50", className)}>
      <pre className={cn("min-w-0 flex-1 px-3 py-2 font-mono select-text", wrap ? "[overflow-wrap:anywhere] whitespace-pre-wrap" : "overflow-x-auto")}>
        <code>
          {wrap
            ? // An option (`--add`) never breaks at its own hyphens.
              command.split(" ").map((word, index) => (
                <Fragment key={index}>
                  {index > 0 && " "}
                  {word.startsWith("-") ? <span className="whitespace-nowrap">{word}</span> : word}
                </Fragment>
              ))
            : command}
        </code>
      </pre>
      <Button
        ref={copyRef}
        type="button"
        variant="ghost"
        size="icon-sm"
        className="m-1"
        aria-label={copied ? t("devices.copied") : t("devices.copyCommand")}
        title={copied ? t("devices.copied") : t("devices.copyCommand")}
        onClick={() => void copy(command)}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
      <span className="sr-only" aria-live="polite">
        {copied ? t("devices.copied") : ""}
      </span>
    </div>
  )
}
