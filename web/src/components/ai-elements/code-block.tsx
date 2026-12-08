"use client";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon, Maximize2Icon } from "lucide-react";
import type { ComponentProps, CSSProperties, HTMLAttributes } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  BundledLanguage,
  BundledTheme,
  HighlighterGeneric,
  ThemedToken,
} from "shiki";
import { createHighlighter } from "shiki";

import {
  CODE_BLOCK_ATTRIBUTE,
  CodePreviewContext,
  CodePreviewRefreshContext,
  type CodeScrollMemory,
  CodeScrollContext,
  PREVIEW_ID_ATTRIBUTE,
} from "./code-preview-context";
import { ScrollFade } from "./scroll-fade";

// Shiki uses bitflags for font styles: 1=italic, 2=bold, 4=underline
// oxlint-disable-next-line eslint(no-bitwise)
const isItalic = (fontStyle: number | undefined) => fontStyle && fontStyle & 1;
// oxlint-disable-next-line eslint(no-bitwise)
const isBold = (fontStyle: number | undefined) => fontStyle && fontStyle & 2;
const isUnderline = (fontStyle: number | undefined) =>
  // oxlint-disable-next-line eslint(no-bitwise)
  fontStyle && fontStyle & 4;

// Transform tokens to include pre-computed keys to avoid noArrayIndexKey lint
interface KeyedToken {
  token: ThemedToken;
  key: string;
}
interface KeyedLine {
  tokens: KeyedToken[];
  key: string;
}

const addKeysToTokens = (lines: ThemedToken[][]): KeyedLine[] =>
  lines.map((line, lineIdx) => ({
    key: `line-${lineIdx}`,
    tokens: line.map((token, tokenIdx) => ({
      key: `line-${lineIdx}-${tokenIdx}`,
      token,
    })),
  }));

// Token rendering component
const TokenSpan = ({ token }: { token: ThemedToken }) => (
  <span
    className="dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
    style={
      {
        backgroundColor: token.bgColor,
        color: token.color,
        fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
        fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
        textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
        ...token.htmlStyle,
      } as CSSProperties
    }
  >
    {token.content}
  </span>
);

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

// Line rendering component
const LineSpan = ({
  keyedLine,
  showLineNumbers,
  wrap,
}: {
  keyedLine: KeyedLine;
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
    {keyedLine.tokens.length === 0
      ? "\n"
      : keyedLine.tokens.map(({ token, key }) => (
          <TokenSpan key={key} token={token} />
        ))}
  </span>
);

// Types
type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: BundledLanguage;
  showLineNumbers?: boolean;
  // Caps the code at about ten lines; longer code scrolls in a box with faded edges.
  capHeight?: boolean;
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
};

export interface CodeBlockPreview {
  /** Names the block across renders; see `CodePreview.id`. */
  id: string;
  /** The dialog's title. */
  title: string;
  /** Called when the reader opens the preview. */
  onOpen?: () => void;
  /** See `CodePreview.focusFallback`. */
  focusFallback?: () => HTMLElement | null;
}

interface TokenizedCode {
  tokens: ThemedToken[][];
  fg: string;
  bg: string;
}

interface CodeBlockContextType {
  code: string;
}

// Context
const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
});

// Highlighter cache (singleton per language)
const highlighterCache = new Map<
  string,
  Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>
>();

/**
 * The highlighted tokens of code already highlighted, least recently used
 * first, bounded by entry count and by the code's total length, so a long
 * session's blocks can't grow it without limit. Code longer than the whole
 * budget isn't kept at all.
 */
export class TokenCache {
  private readonly entries = new Map<string, { tokens: TokenizedCode; size: number }>();
  private total = 0;

  constructor(
    readonly maxEntries: number,
    readonly maxChars: number
  ) {}

  get(key: string): TokenizedCode | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    // Used again: it is the most recent now.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.tokens;
  }

  /** Keeps `tokens` for code of `size` characters, dropping the least recently used to make room. */
  set(key: string, tokens: TokenizedCode, size: number) {
    const old = this.entries.get(key);
    if (old) {
      this.entries.delete(key);
      this.total -= old.size;
    }
    if (size > this.maxChars) {
      return;
    }
    this.entries.set(key, { tokens, size });
    this.total += size;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.total <= this.maxChars) {
        break;
      }
      this.entries.delete(oldest);
      this.total -= entry.size;
    }
  }

  get size() {
    return this.entries.size;
  }

  get chars() {
    return this.total;
  }
}

// Token cache: a few hundred blocks, 8 Mi characters of code in all.
export const tokensCache = new TokenCache(300, 8 * 1024 * 1024);

// Subscribers for async token updates
const subscribers = new Map<string, Set<(result: TokenizedCode) => void>>();

const getTokensCacheKey = (code: string, language: BundledLanguage) => {
  const start = code.slice(0, 100);
  const end = code.length > 100 ? code.slice(-100) : "";
  return `${language}:${code.length}:${start}:${end}`;
};

const getHighlighter = (
  language: BundledLanguage
): Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> => {
  const cached = highlighterCache.get(language);
  if (cached) {
    return cached;
  }

  const highlighterPromise = createHighlighter({
    langs: [language],
    themes: ["github-light", "github-dark"],
  });

  highlighterCache.set(language, highlighterPromise);
  return highlighterPromise;
};

// Create raw tokens for immediate display while highlighting loads
export const createRawTokens = (code: string): TokenizedCode => ({
  bg: "transparent",
  fg: "inherit",
  tokens: code.split("\n").map((line) =>
    line === ""
      ? []
      : [
          {
            color: "inherit",
            content: line,
          } as ThemedToken,
        ]
  ),
});

/**
 * Highlights code without the token cache: for content that is large or
 * that only its full text tells apart (a Library file's preview), which
 * the cache's key (length and both ends) would confuse and keep forever.
 * Only the highlighter for the language is shared.
 */
export const highlightUncached = async (
  code: string,
  language: BundledLanguage
): Promise<TokenizedCode> => {
  const highlighter = await getHighlighter(language);
  const langToUse = highlighter.getLoadedLanguages().includes(language)
    ? language
    : "text";
  const result = highlighter.codeToTokens(code, {
    lang: langToUse,
    themes: { dark: "github-dark", light: "github-light" },
  });
  return {
    bg: result.bg ?? "transparent",
    fg: result.fg ?? "inherit",
    tokens: result.tokens,
  };
};

// Synchronous highlight with callback for async results
export const highlightCode = (
  code: string,
  language: BundledLanguage,
  // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-callbacks)
  callback?: (result: TokenizedCode) => void
): TokenizedCode | null => {
  const tokensCacheKey = getTokensCacheKey(code, language);

  // Return cached result if available
  const cached = tokensCache.get(tokensCacheKey);
  if (cached) {
    return cached;
  }

  // Subscribe callback if provided
  if (callback) {
    if (!subscribers.has(tokensCacheKey)) {
      subscribers.set(tokensCacheKey, new Set());
    }
    subscribers.get(tokensCacheKey)?.add(callback);
  }

  // Start highlighting in background - fire-and-forget async pattern
  getHighlighter(language)
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then)
    .then((highlighter) => {
      const availableLangs = highlighter.getLoadedLanguages();
      const langToUse = availableLangs.includes(language) ? language : "text";

      const result = highlighter.codeToTokens(code, {
        lang: langToUse,
        themes: {
          dark: "github-dark",
          light: "github-light",
        },
      });

      const tokenized: TokenizedCode = {
        bg: result.bg ?? "transparent",
        fg: result.fg ?? "inherit",
        tokens: result.tokens,
      };

      // Cache the result
      tokensCache.set(tokensCacheKey, tokenized, code.length);

      // Notify all subscribers
      const subs = subscribers.get(tokensCacheKey);
      if (subs) {
        for (const sub of subs) {
          sub(tokenized);
        }
        subscribers.delete(tokensCacheKey);
      }
    })
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then), eslint-plugin-promise(prefer-await-to-callbacks)
    .catch((error) => {
      console.error("Failed to highlight code:", error);
      subscribers.delete(tokensCacheKey);
    });

  return null;
};

export const CodeBlockBody = memo(
  ({
    tokenized,
    showLineNumbers,
    wrap = false,
    className,
  }: {
    tokenized: TokenizedCode;
    showLineNumbers: boolean;
    // Long lines wrap instead of scrolling sideways.
    wrap?: boolean;
    className?: string;
  }) => {
    const preStyle = useMemo(
      () => ({
        backgroundColor: tokenized.bg,
        color: tokenized.fg,
      }),
      [tokenized.bg, tokenized.fg]
    );

    const keyedLines = useMemo(
      () => addKeysToTokens(tokenized.tokens),
      [tokenized.tokens]
    );

    return (
      <pre
        className={cn(
          "dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)] m-0 p-4 text-sm",
          wrap && "whitespace-pre-wrap [overflow-wrap:anywhere]",
          className
        )}
        style={preStyle}
      >
        <code
          className={cn(
            "font-mono text-sm",
            showLineNumbers && "[counter-increment:line_0] [counter-reset:line]"
          )}
        >
          {keyedLines.map((keyedLine) => (
            <LineSpan
              key={keyedLine.key}
              keyedLine={keyedLine}
              showLineNumbers={showLineNumbers}
              wrap={wrap}
            />
          ))}
        </code>
      </pre>
    );
  },
  (prevProps, nextProps) =>
    prevProps.tokenized === nextProps.tokenized &&
    prevProps.showLineNumbers === nextProps.showLineNumbers &&
    prevProps.wrap === nextProps.wrap &&
    prevProps.className === nextProps.className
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

export const CodeBlockHeader = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex items-center justify-between border-b bg-muted/80 px-3 py-2 text-muted-foreground text-xs",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

export const CodeBlockTitle = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex items-center gap-2", className)} {...props}>
    {children}
  </div>
);

export const CodeBlockFilename = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement>) => (
  <span className={cn("font-mono", className)} {...props}>
    {children}
  </span>
);

export const CodeBlockActions = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("-my-1 -mr-1 flex items-center gap-2", className)}
    {...props}
  >
    {children}
  </div>
);

// Ten lines of code at the code line height (see index.css) plus the pre's padding.
const CAPPED_HEIGHT = "max-h-[calc(var(--code-font-size)*100/7+2rem)]";

/**
 * The code's tokens: plain at once, highlighted as soon as the highlighter
 * has them (at once when cached).
 */
export const useTokenizedCode = (
  code: string,
  language: BundledLanguage,
  // Never highlighted (see CodeBlockProps.plain).
  plain = false
): TokenizedCode => {
  // Memoized raw tokens for immediate display
  const rawTokens = useMemo(() => createRawTokens(code), [code]);

  // Synchronous cache lookup — avoids setState in effect for cached results
  const syncTokens = useMemo(
    () => (plain ? rawTokens : (highlightCode(code, language) ?? rawTokens)),
    [code, language, rawTokens, plain]
  );

  // Async highlighting result (populated after shiki loads)
  const [asyncTokens, setAsyncTokens] = useState<TokenizedCode | null>(null);
  const asyncKeyRef = useRef({ code, language });

  // Invalidate stale async tokens synchronously during render
  if (
    asyncKeyRef.current.code !== code ||
    asyncKeyRef.current.language !== language
  ) {
    asyncKeyRef.current = { code, language };
    setAsyncTokens(null);
  }

  useEffect(() => {
    if (plain) {
      return;
    }
    let cancelled = false;

    highlightCode(code, language, (result) => {
      if (!cancelled) {
        setAsyncTokens(result);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [code, language, plain]);

  return plain ? rawTokens : (asyncTokens ?? syncTokens);
};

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
 * follows again. It follows as the content grows (its size changes).
 * `startAtEnd`: whether it starts at the end (else where it is, for a box
 * whose place was kept).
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
  useLayoutEffect(() => {
    if (!(follow && box)) {
      return;
    }
    let following = start.current();
    if (following) {
      scrollToEnd(box);
    }
    const onScroll = () => {
      following = atEnd(box);
    };
    const grown = () => {
      if (following) {
        scrollToEnd(box);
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
  language,
  showLineNumbers = false,
  capHeight = false,
  scrollLabel,
  preview,
  followTail = false,
  plain = false,
}: {
  code: string;
  language: BundledLanguage;
  showLineNumbers?: boolean;
  capHeight?: boolean;
  scrollLabel?: string;
  preview?: CodeBlockPreview;
  followTail?: boolean;
  plain?: boolean;
}) => {
  const { t } = useTranslation();
  const tokenized = useTokenizedCode(code, language, plain);
  const openPreview = useContext(CodePreviewContext);
  const enlargeable = preview !== undefined && openPreview !== null;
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
      showLineNumbers={showLineNumbers}
      tokenized={tokenized}
    />
  );

  const box = capHeight ? (
    <ScrollFade className={CAPPED_HEIGHT} label={scrollLabel} ref={boxRef}>
      {body}
    </ScrollFade>
  ) : (
    <div className="relative overflow-auto" ref={boxRef}>
      {body}
    </div>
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
        onClick={() => {
          preview.onOpen?.();
          openPreview({
            id: preview.id,
            title: preview.title,
            code,
            language,
            showLineNumbers,
            focusFallback: preview.focusFallback,
            followTail,
            plain,
          });
        }}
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
  className,
  children,
  ...props
}: CodeBlockProps) => {
  const contextValue = useMemo(() => ({ code }), [code]);

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockContainer
        className={className}
        language={language}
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
        />
      </CodeBlockContainer>
    </CodeBlockContext.Provider>
  );
};

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const timeoutRef = useRef<number>(0);
  const { code } = useContext(CodeBlockContext);

  const copyToClipboard = useCallback(async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      if (!isCopied) {
        await navigator.clipboard.writeText(code);
        setIsCopied(true);
        onCopy?.();
        timeoutRef.current = window.setTimeout(
          () => setIsCopied(false),
          timeout
        );
      }
    } catch (error) {
      onError?.(error as Error);
    }
  }, [code, onCopy, onError, timeout, isCopied]);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    []
  );

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <Button
      className={cn("shrink-0", className)}
      onClick={copyToClipboard}
      size="icon"
      variant="ghost"
      {...props}
    >
      {children ?? <Icon size={14} />}
    </Button>
  );
};

export type CodeBlockLanguageSelectorProps = ComponentProps<typeof Select>;

export const CodeBlockLanguageSelector = (
  props: CodeBlockLanguageSelectorProps
) => <Select {...props} />;

export type CodeBlockLanguageSelectorTriggerProps = ComponentProps<
  typeof SelectTrigger
>;

export const CodeBlockLanguageSelectorTrigger = ({
  className,
  ...props
}: CodeBlockLanguageSelectorTriggerProps) => (
  <SelectTrigger
    className={cn(
      "h-7 border-none bg-transparent px-2 text-xs shadow-none",
      className
    )}
    size="sm"
    {...props}
  />
);

export type CodeBlockLanguageSelectorValueProps = ComponentProps<
  typeof SelectValue
>;

export const CodeBlockLanguageSelectorValue = (
  props: CodeBlockLanguageSelectorValueProps
) => <SelectValue {...props} />;

export type CodeBlockLanguageSelectorContentProps = ComponentProps<
  typeof SelectContent
>;

export const CodeBlockLanguageSelectorContent = ({
  align = "end",
  ...props
}: CodeBlockLanguageSelectorContentProps) => (
  <SelectContent align={align} {...props} />
);

export type CodeBlockLanguageSelectorItemProps = ComponentProps<
  typeof SelectItem
>;

export const CodeBlockLanguageSelectorItem = (
  props: CodeBlockLanguageSelectorItemProps
) => <SelectItem {...props} />;
