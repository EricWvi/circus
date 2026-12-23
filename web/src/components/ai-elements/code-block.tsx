"use client";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { codeLanguage, type CodeLanguage } from "@/components/code/languages";
import {
  type CodeLine,
  type CodeLines,
  useCodeLines,
} from "@/components/code/use-code-lines";
import { cn } from "@/lib/utils";
import { Maximize2Icon } from "lucide-react";
import type { CSSProperties, HTMLAttributes } from "react";
import {
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import {
  CODE_BLOCK_ATTRIBUTE,
  CodePreviewContext,
  CodePreviewRefreshContext,
  type CodeScrollMemory,
  CodeScrollContext,
  PREVIEW_ID_ATTRIBUTE,
} from "./code-preview-context";
import { ScrollFade } from "./scroll-fade";

// Line number styles using CSS counters
const LINE_NUMBER_CLASSES = cn(
  "block",
  "before:content-[counter(line)]",
  "before:inline-block",
  "before:[counter-increment:line]",
  // 2rem and 1rem at the default code size (0.875rem), scaling with it.
  "before:w-[calc(var(--code-font-size)*16/7)]",
  "before:mr-[calc(var(--code-font-size)*8/7)]",
  "before:text-right",
  "before:text-muted-foreground/50",
  "before:font-mono",
  "before:select-none"
);

// Wrapped lines go on under the line's text, not under its number: the
// gutter (its width and margin) hangs out of the line's padding.
const WRAPPED_NUMBERED_LINE = cn(
  "pl-[calc(var(--code-font-size)*24/7)]",
  "-indent-[calc(var(--code-font-size)*24/7)]",
  "before:indent-0"
);

// One line: its pieces, colored by their classes (components/code/highlight.ts).
// Unchanged lines keep their pieces as code grows, so only new ones render.
const CodeLineSpan = memo(
  ({
    line,
    showLineNumbers,
    wrap,
  }: {
    line: CodeLine;
    showLineNumbers: boolean;
    wrap: boolean;
  }) => (
    <span
      className={
        showLineNumbers
          ? cn(LINE_NUMBER_CLASSES, wrap && WRAPPED_NUMBERED_LINE)
          : "block"
      }
    >
      {line.length === 0
        ? "\n"
        : line.map((piece, index) =>
            piece.cls ? (
              // oxlint-disable-next-line eslint-plugin-react(no-array-index-key) -- a line's pieces are only ever replaced as a whole
              <span className={piece.cls} key={index}>
                {piece.text}
              </span>
            ) : (
              piece.text
            )
          )}
    </span>
  )
);

CodeLineSpan.displayName = "CodeLineSpan";

// Types
type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  // A language's name or alias (components/code/languages.ts); plain text
  // for one it doesn't know.
  language: CodeLanguage | (string & {});
  showLineNumbers?: boolean;
  // Caps the code at about ten lines, or at this many; longer code scrolls in
  // a box with faded edges.
  capHeight?: boolean | number;
  // Names that scroll box for assistive technology.
  scrollLabel?: string;
  // Offers an enlarge button, while the code doesn't fit its box, that
  // shows it in the preview dialog (where one is provided).
  preview?: CodeBlockPreview;
  // The code grows at its end (a running task's output): a capped box
  // shows its end and keeps showing it, unless scrolled away from it.
  followTail?: boolean;
  // Plain text, never highlighted: for code that changes too often to be
  // highlighted each time (output still streaming). Nothing is cached.
  plain?: boolean;
  // The code is still coming in (a fence streaming): colored as it grows,
  // from what was colored before, and not cached.
  streaming?: boolean;
};

export interface CodeBlockPreview {
  /** Names the block across renders; see `CodePreview.id`. */
  id: string;
  /** The dialog's title. */
  title: string;
  /** See `CodePreview.plainTitle`. */
  plainTitle?: boolean;
  /**
   * Where its enlarge button is: in the block's corner while the code
   * doesn't fit (the default), or in the block's own header, given as a
   * `CodeBlockEnlargeButton` (a fence's).
   */
  button?: "corner" | "header";
  /** Called when the reader opens the preview. */
  onOpen?: () => void;
  /** See `CodePreview.focusFallback`. */
  focusFallback?: () => HTMLElement | null;
}

export const CodeBlockBody = memo(
  ({
    lines,
    showLineNumbers,
    wrap = false,
    className,
  }: {
    lines: CodeLines;
    showLineNumbers: boolean;
    // Long lines wrap instead of scrolling sideways.
    wrap?: boolean;
    className?: string;
  }) => (
    <pre
      className={cn(
        "m-0 p-4 text-sm text-(--code-foreground)",
        wrap && "whitespace-pre-wrap [overflow-wrap:anywhere]",
        className
      )}
    >
      <code
        className={cn(
          "font-mono text-sm",
          showLineNumbers && "[counter-increment:line_0] [counter-reset:line]"
        )}
      >
        {lines.map((line, index) => (
          <CodeLineSpan
            // oxlint-disable-next-line eslint-plugin-react(no-array-index-key) -- a line is where it is in the code
            key={index}
            line={line}
            showLineNumbers={showLineNumbers}
            wrap={wrap}
          />
        ))}
      </code>
    </pre>
  )
);

CodeBlockBody.displayName = "CodeBlockBody";

export const CodeBlockContainer = ({
  className,
  language,
  style,
  ...props
}: HTMLAttributes<HTMLDivElement> & { language: string }) => (
  <div
    className={cn(
      "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
      className
    )}
    data-language={language}
    style={{
      containIntrinsicSize: "auto 200px",
      contentVisibility: "auto",
      ...style,
    }}
    {...props}
  />
);

/** A row over the code: what it is, and what can be done with it. */
export const CodeBlockHeader = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex min-h-8 items-center justify-between gap-2 border-b bg-muted/80 py-1 pr-1 pl-3 text-muted-foreground text-xs",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

interface PreviewOpening {
  code: string;
  language: string;
  showLineNumbers: boolean;
  preview: CodeBlockPreview;
  followTail: boolean;
  plain: boolean;
}

/** Opens a block's preview; null where no preview dialog is provided. */
const usePreviewOpener = ({
  code,
  language,
  showLineNumbers,
  preview,
  followTail,
  plain,
}: PreviewOpening): (() => void) | null => {
  const openPreview = useContext(CodePreviewContext);
  if (openPreview === null) {
    return null;
  }
  return () => {
    preview.onOpen?.();
    openPreview({
      id: preview.id,
      title: preview.title,
      plainTitle: preview.plainTitle,
      code,
      language: codeLanguage(language),
      showLineNumbers,
      focusFallback: preview.focusFallback,
      followTail,
      plain,
    });
  };
};

/**
 * The enlarge button of a block whose header holds it (`button: "header"`):
 * as the header's other buttons, always there where a preview dialog is
 * provided, none elsewhere. Pass what the block itself is given.
 */
export const CodeBlockEnlargeButton = ({
  code,
  language,
  showLineNumbers = false,
  preview,
  followTail = false,
  plain = false,
}: Pick<PreviewOpening, "code" | "language" | "preview"> &
  Partial<Pick<PreviewOpening, "showLineNumbers" | "followTail" | "plain">>) => {
  const { t } = useTranslation();
  const open = usePreviewOpener({ code, language, showLineNumbers, preview, followTail, plain });
  if (open === null) {
    return null;
  }
  const label = t("session.tool.enlarge", { title: preview.title });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          onClick={open}
          size="icon-xs"
          type="button"
          variant="ghost"
          {...{ [PREVIEW_ID_ATTRIBUTE]: preview.id }}
        >
          <Maximize2Icon aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

// Ten lines of code at the code line height (see index.css) plus the pre's
// padding, or as many as `--code-block-lines` says.
const CAPPED_HEIGHT =
  "max-h-[calc(var(--code-font-size)*var(--code-block-lines,10)*10/7+2rem)]";

const cappedLines = (capHeight: number | true): CSSProperties | undefined =>
  capHeight === true
    ? undefined
    : ({ "--code-block-lines": capHeight } as CSSProperties);

// Fractional layout sizes leave a pixel of slack.
const OVERFLOW_SLACK = 1;

/** Whether a scroll box shows the end of its content. */
export const atEnd = (box: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): boolean => box.scrollTop + box.clientHeight >= box.scrollHeight - 2;

/** Shows the end of a scroll box's content. */
const scrollToEnd = (box: HTMLElement) => {
  box.scrollTop = box.scrollHeight;
};

/**
 * Keeps `box` at the end of its content while `follow` is set, as long as
 * the reader hasn't scrolled away from the end; back at the end, it
 * follows again. It follows as the content grows (its size changes), and
 * shows the end once more when it stops, if the reader was there.
 * `startAtEnd`: whether it starts at the end (else where it is, for a box
 * whose place was kept). When `follow` comes back on for the same box (a
 * fence's block streaming again), it keeps what the reader chose: it goes
 * back to the end only if they hadn't scrolled away from it.
 */
export const useFollowTail = (
  box: HTMLElement | null,
  follow: boolean,
  startAtEnd: () => boolean = () => true
) => {
  const start = useRef(startAtEnd);
  useLayoutEffect(() => {
    start.current = startAtEnd;
  });
  // Whether the reader is at the end, for `box`, across turns of `follow`.
  const reader = useRef<{ box: HTMLElement; following: boolean } | null>(
    null
  );
  useLayoutEffect(() => {
    if (!box) {
      return;
    }
    const kept = reader.current?.box === box ? reader.current : null;
    if (!follow) {
      // It stops following with the content's last change (a stream's last
      // line and its end come together): a reader at the end sees that too.
      if (kept?.following) {
        scrollToEnd(box);
      }
      return;
    }
    const state = kept ?? { box, following: start.current() };
    reader.current = state;
    // Where it last scrolled to itself: the scroll event that follows may
    // come once the content has grown again, no longer at the end, and
    // isn't the reader's doing.
    let own: number | null = null;
    const toEnd = () => {
      scrollToEnd(box);
      own = box.scrollTop;
    };
    if (state.following) {
      toEnd();
    }
    const onScroll = () => {
      if (box.scrollTop === own) {
        return;
      }
      own = null;
      state.following = atEnd(box);
    };
    const grown = () => {
      if (state.following) {
        toEnd();
      }
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(grown);
    for (const element of [box, ...box.children]) {
      observer?.observe(element);
    }
    return () => {
      box.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [follow, box]);
};

/** Whether a scroll box's content doesn't fit it, either way. */
export const overflows = (box: {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}): boolean =>
  box.scrollWidth > box.clientWidth + OVERFLOW_SLACK ||
  box.scrollHeight > box.clientHeight + OVERFLOW_SLACK;

/**
 * Whether the scroll box given to the returned ref overflows, measured
 * while `watch` is set, and again whenever the box or its content changes
 * size, the code's width included (its `pre` is as wide as its longest
 * line), and once web fonts have loaded.
 */
const useOverflows = (watch: boolean) => {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    if (!(watch && box)) {
      return;
    }
    const measure = () => setOverflowing(overflows(box));
    measure();
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    let gone = false;
    fonts?.ready.then(() => {
      if (!gone) {
        measure();
      }
    });
    fonts?.addEventListener("loadingdone", measure);
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    for (const element of [box, ...box.children, ...box.querySelectorAll("pre")]) {
      observer?.observe(element);
    }
    return () => {
      gone = true;
      fonts?.removeEventListener("loadingdone", measure);
      observer?.disconnect();
    };
  }, [watch, box]);
  return [box, setBox, watch && overflowing] as const;
};

/**
 * Keeps how far a named block is scrolled in `memory`, so the block
 * rendered anew (a tool card moving into its group as its turn ends) shows
 * the same part. Returns the cleanup.
 */
const keepScroll = (box: HTMLElement, id: string, memory: CodeScrollMemory) => {
  const last = memory.get(id);
  if (last) {
    box.scrollTop = last.top;
    box.scrollLeft = last.left;
  }
  const remember = () =>
    memory.set(id, { top: box.scrollTop, left: box.scrollLeft });
  box.addEventListener("scroll", remember, { passive: true });
  return () => box.removeEventListener("scroll", remember);
};

export const CodeBlockContent = ({
  code,
  language: languageName,
  showLineNumbers = false,
  capHeight = false,
  scrollLabel,
  preview,
  followTail = false,
  plain = false,
  streaming = false,
}: {
  code: string;
  language: string;
  showLineNumbers?: boolean;
  capHeight?: boolean | number;
  scrollLabel?: string;
  preview?: CodeBlockPreview;
  followTail?: boolean;
  plain?: boolean;
  streaming?: boolean;
}) => {
  const { t } = useTranslation();
  const language = codeLanguage(languageName);
  const lines = useCodeLines(code, language, { plain, cache: !streaming });
  const open = usePreviewOpener({
    code,
    language: languageName,
    showLineNumbers,
    preview: preview ?? { id: "", title: "" },
    followTail,
    plain,
  });
  // In the corner, while the code doesn't fit.
  const enlargeable =
    preview !== undefined && preview.button !== "header" && open !== null;
  const [boxElement, boxRef, overflowing] = useOverflows(enlargeable);
  const previewId = preview?.id;
  const scrollMemory = useContext(CodeScrollContext);
  useLayoutEffect(
    () =>
      boxElement && previewId && scrollMemory
        ? keepScroll(boxElement, previewId, scrollMemory)
        : undefined,
    [boxElement, previewId, scrollMemory]
  );
  // A block rendered anew where the reader had scrolled stays there.
  useFollowTail(boxElement, followTail, () =>
    previewId && scrollMemory?.get(previewId) && boxElement
      ? atEnd(boxElement)
      : true
  );
  // The dialog showing this block shows its new code.
  const refreshPreview = useContext(CodePreviewRefreshContext);
  useEffect(() => {
    if (previewId) {
      refreshPreview?.(previewId, code, plain);
    }
  }, [refreshPreview, previewId, code, plain]);
  const body = (
    <CodeBlockBody
      // As wide as its longest line: its size tells when the code grows sideways.
      className="w-max min-w-full"
      lines={lines}
      showLineNumbers={showLineNumbers}
    />
  );

  const box =
    capHeight === false || capHeight === 0 ? (
      <div className="relative overflow-auto" ref={boxRef}>
        {body}
      </div>
    ) : (
      <ScrollFade
        className={CAPPED_HEIGHT}
        label={scrollLabel}
        ref={boxRef}
        style={cappedLines(capHeight)}
      >
        {body}
      </ScrollFade>
    );
  if (!(enlargeable && overflowing)) {
    return box;
  }
  return (
    <>
      {box}
      <Button
        aria-label={t("session.tool.enlarge", { title: preview.title })}
        className="absolute top-1.5 right-1.5 bg-background/90 text-muted-foreground shadow-xs hover:text-foreground"
        onClick={open ?? undefined}
        size="icon-xs"
        title={t("session.tool.enlarge", { title: preview.title })}
        type="button"
        variant="outline"
        {...{ [PREVIEW_ID_ATTRIBUTE]: preview.id }}
      >
        <Maximize2Icon aria-hidden />
      </Button>
    </>
  );
};

export const CodeBlock = ({
  code,
  language,
  showLineNumbers = false,
  capHeight = false,
  scrollLabel,
  preview,
  followTail,
  plain,
  streaming,
  className,
  children,
  ...props
}: CodeBlockProps) => (
  <CodeBlockContainer
    className={className}
    language={codeLanguage(language)}
    {...(preview ? { [CODE_BLOCK_ATTRIBUTE]: preview.id } : {})}
    {...props}
  >
    {children}
    <CodeBlockContent
      code={code}
      language={language}
      showLineNumbers={showLineNumbers}
      capHeight={capHeight}
      scrollLabel={scrollLabel}
      preview={preview}
      followTail={followTail}
      plain={plain}
      streaming={streaming}
    />
  </CodeBlockContainer>
);
