import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { StreamdownTranslations } from "streamdown"

const keys = [
  "close",
  "copied",
  "copyLink",
  "copyTable",
  "copyTableAsCsv",
  "copyTableAsMarkdown",
  "copyTableAsTsv",
  "downloadDiagram",
  "downloadDiagramAsMmd",
  "downloadDiagramAsPng",
  "downloadDiagramAsSvg",
  "downloadImage",
  "downloadTable",
  "downloadTableAsCsv",
  "downloadTableAsMarkdown",
  "errorMermaid",
  "exitFullscreen",
  "externalLinkWarning",
  "imageNotAvailable",
  "mermaidAriaLabel",
  "mermaidFormatMmd",
  "mermaidFormatPng",
  "mermaidFormatSvg",
  "openExternalLink",
  "openLink",
  "resetView",
  "tableFormatCsv",
  "tableFormatMarkdown",
  "tableFormatTsv",
  "viewFullscreen",
  "zoomIn",
  "zoomOut",
] as const satisfies readonly (keyof StreamdownTranslations)[]

// Labels of Streamdown's own code block, which no page shows: fences are
// the app's code blocks (components/ai-elements/markdown-code.tsx).
type Unused = "copyCode" | "downloadFile"

// Fails to typecheck when Streamdown gains a label this list lacks.
type Missing = Exclude<keyof StreamdownTranslations, (typeof keys)[number] | Unused>
const complete: [Missing] extends [never] ? true : Missing = true
void complete

/** Streamdown's control labels in the active language. */
export function useStreamdownTranslations(): Partial<StreamdownTranslations> {
  const { t } = useTranslation()
  return useMemo(() => {
    const labels: Partial<StreamdownTranslations> = {}
    for (const key of keys) labels[key] = t(`markdown.${key}`)
    return labels
  }, [t])
}
