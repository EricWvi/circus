// Code in Markdown (Streamdown): a fence shows as the app's other code
// blocks do, in the shared CodeBlock, with a header that names its language,
// enlarges it and copies it. Inline code and Mermaid diagrams stay
// Streamdown's own; inline code that is a file's path as a whole, in a
// message on a main session's page, is a link to the file's tab
// (`components/files/code-paths.tsx`).

import {
  type ComponentProps,
  isValidElement,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useId,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { defaultComponents, type ExtraProps, useIsCodeFenceIncomplete } from "streamdown";

import { CopyButton } from "@/components/copy-button";
import { useCodePath } from "@/components/files/code-path-info";
import { cn } from "@/lib/utils";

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

/**
 * How a path's inline code differs from any other: a dotted underline in the
 * text's color, at the offset of the ⌘/Ctrl one (`::highlight(text-path)`),
 * solid and a hand when pointed at, and the focus ring. Nothing that takes
 * room: the box is the same as without it.
 */
const PATH_CODE =
  "cursor-pointer underline decoration-dotted decoration-1 underline-offset-2 outline-none hover:decoration-solid focus-visible:decoration-solid focus-visible:ring-2 focus-visible:ring-ring/50";

/** How far the pointer may move between the press and the click for it to be a click, not a drag (CSS pixels). */
const DRAG_SLOP = 4;

/** A selection that isn't collapsed, as its ends; null for none. */
type SelectionEnds = readonly [Node | null, number, Node | null, number];

function selectionEnds(doc: Document): SelectionEnds | null {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed) return null;
  return [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset];
}

const sameEnds = (a: SelectionEnds | null, b: SelectionEnds | null) =>
  a !== null && b !== null && a.every((end, i) => end === b[i]);

/**
 * Inline code, as Streamdown shows it; where its text is a file's path that
 * opens (`useCodePath`), also a link to the file's tab: it opens at its line
 * on a plain click (and on ⌘/Ctrl+click, which the page's path listeners
 * leave to it) and on Enter, a link for the keyboard and screen readers (in
 * the Tab order, though a press doesn't focus it). A press that selects
 * text (a drag, a selection it made or changed) or a double click's second
 * opens nothing. One element either way, so a span that becomes a path (or
 * stops being one) while its message streams stays the same node.
 */
function InlineCode(props: CodeProps) {
  const { t } = useTranslation();
  const codePath = useCodePath(typeof props.children === "string" ? props.children : null);
  // Where the press was, and the selection there then.
  const press = useRef<{ x: number; y: number; selection: SelectionEnds | null } | null>(null);
  if (!codePath) return <defaultComponents.code {...props} />;
  const onMouseDown = (event: MouseEvent<HTMLElement>) => {
    press.current =
      event.button === 0
        ? { x: event.clientX, y: event.clientY, selection: selectionEnds(event.currentTarget.ownerDocument) }
        : null;
    // Not focusable at the moment of the press, so the press doesn't focus
    // it (only the keyboard does): Chrome starts no selection dragged from
    // the start of the text of a focusable element the press moved focus
    // into. Focusable again in the next task.
    const element = event.currentTarget;
    element.removeAttribute("tabindex");
    setTimeout(() => element.setAttribute("tabindex", "0"));
  };
  const onClick = (event: MouseEvent<HTMLElement>) => {
    const at = press.current;
    press.current = null;
    if (event.button !== 0 || event.detail > 1) return;
    if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > DRAG_SLOP) return;
    // A selection the press made (or changed: Shift) is the press's; one it
    // found there (a click inside it, which the browser collapses only after
    // the click) isn't.
    const selection = selectionEnds(event.currentTarget.ownerDocument);
    if (selection !== null && !sameEnds(selection, at?.selection ?? null)) return;
    codePath.open();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    codePath.open();
  };
  const { path, line } = codePath;
  return (
    <defaultComponents.code
      {...props}
      className={cn(props.className, PATH_CODE)}
      role="link"
      tabIndex={0}
      aria-label={line === undefined ? t("files.openPath", { path }) : t("files.openPathLine", { path, line })}
      data-code-path={codePath.tabPath}
      data-code-path-line={line}
      onMouseDown={onMouseDown}
      onClick={onClick}
      onKeyDown={onKeyDown}
    />
  );
}

function markdownCode(diagrams: boolean) {
  const MarkdownCode = (props: CodeProps) => {
    // Streamdown tells a fence from inline code by this attribute, which its `pre` adds.
    const fence = "data-block" in props;
    const streaming = useIsCodeFenceIncomplete();
    const language = props.className?.match(LANGUAGE)?.[1] ?? "";
    if (!fence) return <InlineCode {...props} />;
    if (diagrams && language === "mermaid") {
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
