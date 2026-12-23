// Code in Markdown (Streamdown): a fence shows as the app's other code
// blocks do, in the shared CodeBlock, with a header that names its language,
// enlarges it and copies it. Inline code and Mermaid diagrams stay
// Streamdown's own.

import { type ComponentProps, isValidElement, type ReactNode, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { defaultComponents, type ExtraProps, useIsCodeFenceIncomplete } from "streamdown";

import { CopyButton } from "@/components/copy-button";

import { CodeBlock, CodeBlockEnlargeButton, CodeBlockHeader, type CodeBlockPreview } from "./code-block";

/** How many lines of a fence show before it scrolls: about the 400 pixels Streamdown gave one. */
export const FENCE_LINES = 20;

const LANGUAGE = /language-([^\s]+)/;

type CodeProps = ComponentProps<"code"> & ExtraProps;

/** The fence's text, as Streamdown hands it over, without its last line breaks. */
function textOf(children: ReactNode): string {
  const props = isValidElement(children) ? (children.props as { children?: unknown }) : null;
  const text = typeof children === "string" ? children : typeof props?.children === "string" ? props.children : "";
  return text.replace(/\n+$/, "");
}

/**
 * A fence: over the code, with line numbers, its language as written, a
 * button that shows it in the preview dialog (where one is provided) and
 * one that copies it.
 */
export function CodeFence({ code, language, streaming }: { code: string; language: string; streaming: boolean }) {
  const { t } = useTranslation();
  // The fence's own, for as long as it is shown: two fences alike differ.
  const id = `fence:${useId()}`;
  const title = language || t("code.untitled");
  const preview = useMemo<CodeBlockPreview>(() => ({ id, title, plainTitle: true, button: "header" }), [id, title]);
  return (
    <CodeBlock
      className="my-4"
      code={code}
      language={language}
      showLineNumbers
      capHeight={FENCE_LINES}
      scrollLabel={language ? t("code.blockNamed", { language }) : t("code.block")}
      preview={preview}
      streaming={streaming}
      // Its end stays in view while it streams in, unless scrolled away from.
      followTail={streaming}
      data-code-fence
      data-incomplete={streaming || undefined}
    >
      <CodeBlockHeader data-code-fence-header>
        <span className="min-w-0 truncate font-mono" translate="no">
          {language}
        </span>
        {/* Copy stays last, where it was before there was more than one. */}
        <div className="flex shrink-0 items-center gap-1">
          <CodeBlockEnlargeButton
            code={code}
            language={language}
            showLineNumbers
            preview={preview}
            followTail={streaming}
          />
          <CopyButton text={code} label={t("code.copy")} />
        </div>
      </CodeBlockHeader>
    </CodeBlock>
  );
}

function markdownCode(diagrams: boolean) {
  const MarkdownCode = (props: CodeProps) => {
    // Streamdown tells a fence from inline code by this attribute, which its `pre` adds.
    const fence = "data-block" in props;
    const streaming = useIsCodeFenceIncomplete();
    const language = props.className?.match(LANGUAGE)?.[1] ?? "";
    if (!fence || (diagrams && language === "mermaid")) {
      return <defaultComponents.code {...props} />;
    }
    return <CodeFence code={textOf(props.children)} language={language} streaming={streaming} />;
  };
  MarkdownCode.displayName = "MarkdownCode";
  return MarkdownCode;
}

/** For Streamdown's `components`: fences in the shared code block, Mermaid ones as code too. */
export const codeComponents = { code: markdownCode(false) };

/** For Streamdown's `components` where the Mermaid plugin draws `mermaid` fences. */
export const codeComponentsWithDiagrams = { code: markdownCode(true) };
