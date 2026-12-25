import { useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { useFrameValue } from "@/hooks/use-frame-value"

import { Section } from "./tool-section"

/**
 * A command's output under its heading, capped and enlarged on request,
 * for a Codex command and a Claude Code Bash call alike. While the command
 * runs (`live`) it is plain text redrawn at most once a frame, following
 * its end as it grows; once it ended it is highlighted in the same block,
 * so the switch doesn't remount it. `cutNote`: a quiet line above it saying
 * its beginning is left out.
 */
export function CommandOutput({
  output,
  live,
  cutNote,
  preview,
}: {
  output: string
  live: boolean
  cutNote?: string
  preview: { id: string; title: string; onOpen?: () => void; focusFallback: () => HTMLElement | null }
}) {
  const { t } = useTranslation()
  const shown = useFrameValue(output, live)
  return (
    <Section label={t("session.tool.output")}>
      {cutNote && (
        <p className="text-xs text-muted-foreground" data-output-cut>
          {cutNote}
        </p>
      )}
      <CodeBlock
        code={shown}
        language="text"
        capHeight
        plain={live}
        followTail={live}
        scrollLabel={t("session.tool.output")}
        preview={preview}
      />
    </Section>
  )
}
