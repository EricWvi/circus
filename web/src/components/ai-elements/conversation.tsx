"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { UIMessage } from "ai";
import { ArrowDownIcon, DownloadIcon } from "lucide-react";
import type { ComponentProps, RefObject } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";
import {
  StickToBottom,
  type StickToBottomContext,
  type StickToBottomState,
  useStickToBottomContext,
} from "use-stick-to-bottom";

export type ConversationProps = ComponentProps<typeof StickToBottom>;

// Following the end jumps rather than animates: opening a session, new
// events, a card opening or closing and sending all land at once.
export const Conversation = ({ className, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn("relative flex-1 overflow-y-hidden", className)}
    initial="instant"
    resize="instant"
    role="log"
    {...props}
  />
);

export type ConversationContentProps = ComponentProps<
  typeof StickToBottom.Content
>;

const CARD_TRIGGER = '[data-slot="collapsible-trigger"]';

// A card that may be rendered anew (a tool card moving into its group as
// its turn ends) names itself with this attribute, so a held trigger can be
// found again.
const ITEM_ATTRIBUTE = "data-tool-call";

/** The trigger of the card named `item`, found again after it was rendered anew. */
const findTrigger = (content: Element, item: string | null) =>
  item === null
    ? null
    : (content
        .querySelector(`[${ITEM_ATTRIBUTE}="${CSS.escape(item)}"]`)
        // Its own toggle: a child of the card, or of its title row when
        // that has a file's name beside the toggle.
        ?.querySelector(
          `:scope > ${CARD_TRIGGER}, :scope > [data-tool-header] > ${CARD_TRIGGER}`
        ) ?? null);

/**
 * The room to leave after the content so a view whose top is at `scrollTop`
 * still fits: the browser would otherwise pull a view past the end back up.
 * A view at the top needs none, however short the content.
 */
export const endPadding = ({
  scrollTop,
  clientHeight,
  contentHeight,
}: {
  scrollTop: number;
  clientHeight: number;
  contentHeight: number;
}): number =>
  scrollTop > 0
    ? Math.max(0, Math.ceil(scrollTop + clientHeight - contentHeight))
    : 0;

// How far from the end a view still is at it: the library stops a pixel
// short of the end, and layout sizes are fractional.
const AT_END_SLACK = 2;

/**
 * Whether the view is to follow the end of its content now, as the content
 * changed size, and not a frame later: the library follows only in its next
 * animation frame, so the grown content would be painted once below the fold
 * first. Only while it follows the end (`following`: the library says it is at
 * the bottom and nothing stopped it), and no held element is to stay where it
 * is (`holding`); not while a pointer is down in it (a selection being dragged,
 * the scrollbar), which the library waits for; and only when the view was at the
 * end of the content as it was last laid out (`before`) and hasn't moved up
 * since (`scrollTop`), so a reader who scrolled away, even in this frame, is
 * left there. Otherwise the library does what it does.
 */
export const followsNow = ({
  following,
  holding,
  pointerDown,
  scrollTop,
  before,
}: {
  following: boolean;
  holding: boolean;
  pointerDown: boolean;
  scrollTop: number;
  before: { scrollTop: number; scrollHeight: number; clientHeight: number };
}): boolean =>
  following &&
  !holding &&
  !pointerDown &&
  before.scrollHeight - before.clientHeight - before.scrollTop <= AT_END_SLACK &&
  scrollTop >= before.scrollTop - AT_END_SLACK;

const topIn = (scroll: Element, element: Element) =>
  element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;

/** Keys that scroll the view, as the reader's own scrolling. */
const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** How to hold an element in place (see `ConversationHold.holdPlace`). */
export interface HoldOptions {
  /** Whether the view followed the end before; if not, it doesn't start to. */
  following: boolean;
  /**
   * The view's scroll position and the content's height from before the
   * change that moved the element, when the change happened before the
   * hold: the browser pulling the view up as the content got shorter is
   * then the hold's to undo, not the reader's scrolling.
   */
  before?: { scrollTop: number; height: number };
  /** The element again once it was rendered anew; when none, the hold ends. */
  findAgain?: () => Element | null;
}

export interface ConversationHold {
  /**
   * Keeps `element` with its top at `top` in the view (relative to the
   * view's top), as a clicked card is kept, until the reader scrolls.
   */
  holdPlace: (element: Element, top: number, options: HoldOptions) => void;
  /** The element held now and its top in the view; null when none is. */
  held: () => { element: Element; top: number } | null;
}

const ConversationHoldContext = createContext<ConversationHold | null>(null);

/** Holding elements in place in the conversation; null outside its content. */
export const useConversationHold = () => useContext(ConversationHoldContext);

/**
 * Keeps an element where it is on screen, a clicked card's trigger while
 * the card opens or closes, or what the reader looked at when the
 * conversation changes under it: after every change in the content's
 * size, and before it is painted, scrolls the view by however far the
 * element moved. Where the content got too short to keep the view (a card
 * closing near the end), the end is padded by the missing height. The
 * padding stays until new content fills it, or goes at once when the
 * content's end is below the view again, so the reader can scroll down into
 * it and catch up with the end. The element is held until the reader
 * scrolls (or reaches for the view) or something else scrolls it.
 *
 * At the same point, a view that follows the end is scrolled to its end
 * (see `followsNow`), so the content's growth and the scroll that keeps the
 * end in view are painted together rather than a frame apart.
 */
const useHeldCard = (
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
  stopScroll: () => void,
  state: StickToBottomState
) => {
  // The held element, how to find it again, its top in the view, whether
  // the view followed the end when it was held, and the view and content as
  // last settled.
  const held = useRef<{
    target: Element;
    findAgain: (() => Element | null) | null;
    top: number;
    following: boolean;
    scrollTop: number;
    height: number;
    // Held after the change that moved it: the end gets only the padding the
    // view needs, as the content changed both above and below it.
    afterChange: boolean;
  }>(null);

  useEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!(scroll && content)) {
      return;
    }
    let padding = 0;
    let lastHeight = content.getBoundingClientRect().height;
    let lastScrollTop = scroll.scrollTop;
    let lastScrollHeight = scroll.scrollHeight;
    let lastClientHeight = scroll.clientHeight;
    let pointerDown = false;
    const release = () => {
      held.current = null;
      // The browser's own scroll anchoring would move the view while the
      // card is held; it is back once the card is let go.
      scroll.style.overflowAnchor = "";
    };
    const settle = () => {
      const height = content.getBoundingClientRect().height;
      const { clientHeight } = scroll;
      const card = held.current;
      if (card && !card.target.isConnected) {
        const again = card.findAgain?.();
        if (again) {
          card.target = again;
        }
      }
      if (card) {
        // With scroll anchoring off, the browser moves the view only to
        // pull it up as content got shorter, by no more than it shrank:
        // that is the card's to undo. Any other scroll is the reader's, or
        // following the end, and lets the card go. Not so for a hold made
        // after a change: the browser may have moved the view since (scroll
        // anchoring, while something laid the change out before the hold),
        // and the correction below undoes whatever it did.
        const { scrollTop } = scroll;
        const pulledUp =
          height < card.height &&
          scrollTop < card.scrollTop &&
          card.scrollTop - scrollTop <= card.height - height + 1;
        if (
          !card.target.isConnected ||
          (!card.afterChange &&
            !pulledUp &&
            Math.abs(scrollTop - card.scrollTop) > 1)
        ) {
          release();
        }
      }
      let { scrollTop } = scroll;
      // When the content changes, the padding's end keeps its place in the
      // view: new content at the end fills the padding, while content
      // growing above the view (which scroll anchoring scrolls past) leaves
      // it as it is. A scroll alone leaves it as it is too.
      let next =
        height === lastHeight
          ? padding
          : Math.max(
              0,
              Math.ceil(lastHeight + padding - lastScrollTop + scrollTop - height)
            );
      if (held.current) {
        const drift = topIn(scroll, held.current.target) - held.current.top;
        if (Math.abs(drift) >= 0.5) {
          scrollTop += drift;
        }
        if (held.current.afterChange) {
          held.current.afterChange = false;
          next = 0;
        }
        next = Math.max(
          next,
          endPadding({ scrollTop, clientHeight, contentHeight: height })
        );
      }
      if (scrollTop + clientHeight <= height) {
        next = 0;
      }
      if (next !== padding) {
        padding = next;
        scroll.style.paddingBottom = padding ? `${padding}px` : "";
      }
      if (scrollTop !== scroll.scrollTop) {
        scroll.scrollTop = scrollTop;
      }
      // Following the end in the frame the content grew in.
      const target = state.calculatedTargetScrollTop;
      if (
        scroll.scrollTop < target &&
        followsNow({
          following: state.isAtBottom && !state.escapedFromLock,
          holding: held.current !== null && !held.current.following,
          pointerDown,
          scrollTop: scroll.scrollTop,
          before: {
            scrollTop: lastScrollTop,
            scrollHeight: lastScrollHeight,
            clientHeight: lastClientHeight,
          },
        })
      ) {
        // A card held as it closed while the view followed the end is let
        // go, as the library's own scroll would.
        release();
        // Through the library, which then takes the scroll for its own.
        state.scrollTop = target;
      }
      lastScrollHeight = scroll.scrollHeight;
      lastClientHeight = clientHeight;
      lastHeight = height;
      lastScrollTop = scroll.scrollTop;
      if (held.current) {
        held.current.scrollTop = scroll.scrollTop;
        held.current.height = height;
        // Content getting shorter near the end makes the library follow the
        // end again; a view that was not following stays put.
        if (!held.current.following && state.isAtBottom) {
          stopScroll();
        }
      }
    };
    const onIntent = (event: Event) => {
      const card = held.current;
      if (!card) {
        return;
      }
      if (event.type === "keydown" && !SCROLL_KEYS.has((event as KeyboardEvent).key)) {
        return;
      }
      if (
        (event.type === "pointerdown" || event.type === "touchstart") &&
        card.target.contains(event.target as Node)
      ) {
        return;
      }
      release();
    };
    const onPointerDown = () => {
      pointerDown = true;
    };
    const onPointerUp = () => {
      pointerDown = false;
    };
    const intents = ["wheel", "touchstart", "pointerdown", "keydown"];
    const ups = ["pointerup", "pointercancel"];
    const observer = new ResizeObserver(settle);
    observer.observe(content);
    scroll.addEventListener("scroll", settle, { passive: true });
    for (const type of intents) {
      scroll.addEventListener(type, onIntent, { passive: true });
    }
    scroll.addEventListener("pointerdown", onPointerDown, { passive: true });
    for (const type of ups) {
      window.addEventListener(type, onPointerUp, { capture: true, passive: true });
    }
    return () => {
      observer.disconnect();
      scroll.removeEventListener("scroll", settle);
      for (const type of intents) {
        scroll.removeEventListener(type, onIntent);
      }
      scroll.removeEventListener("pointerdown", onPointerDown);
      for (const type of ups) {
        window.removeEventListener(type, onPointerUp, { capture: true });
      }
      held.current = null;
      scroll.style.paddingBottom = "";
      scroll.style.overflowAnchor = "";
    };
  }, [scrollRef, contentRef, stopScroll, state]);

  return useMemo(
    (): ConversationHold => ({
      holdPlace: (target, top, { following, before, findAgain }) => {
        const scroll = scrollRef.current;
        if (!scroll) {
          return;
        }
        held.current = {
          target,
          findAgain: findAgain ?? null,
          top,
          following,
          scrollTop: before?.scrollTop ?? scroll.scrollTop,
          height:
            before?.height ??
            contentRef.current?.getBoundingClientRect().height ??
            0,
          afterChange: before !== undefined,
        };
        scroll.style.overflowAnchor = "none";
      },
      held: () => {
        const card = held.current;
        return card ? { element: card.target, top: card.top } : null;
      },
    }),
    [scrollRef, contentRef]
  );
};

export const ConversationContent = ({
  className,
  onClickCapture,
  children,
  ...props
}: ConversationContentProps) => {
  const { stopScroll, scrollRef, contentRef, state } =
    useStickToBottomContext();
  const hold = useHeldCard(scrollRef, contentRef, stopScroll, state);
  return (
    <StickToBottom.Content
      // The conversation is what one copies from: its text selects, unlike
      // the rest of the app's (see index.css). Its chrome (buttons, usage
      // lines, message times) opts out again.
      className={cn("flex select-text flex-col gap-8 p-4", className)}
      // Opening or closing a card keeps it where it is. Opening also stops
      // following the end, which would scroll the card up to keep the end in
      // view; closing keeps following, as nothing is added. Capture runs
      // before the trigger toggles, so aria-expanded is still the state
      // being left.
      onClickCapture={(event) => {
        const trigger = (event.target as Element).closest?.(CARD_TRIGGER);
        if (trigger) {
          const opening = trigger.getAttribute("aria-expanded") === "false";
          if (opening) {
            stopScroll();
          }
          const scroll = scrollRef.current;
          const content = contentRef.current;
          if (scroll && content) {
            // The card: the toggle's parent, or its title row's.
            const parent = trigger.parentElement;
            const card = parent?.hasAttribute("data-tool-header")
              ? parent.parentElement
              : parent;
            const item = card?.getAttribute(ITEM_ATTRIBUTE) ?? null;
            hold.holdPlace(trigger, topIn(scroll, trigger), {
              following: state.isAtBottom && !opening,
              findAgain: () => findTrigger(content, item),
            });
          }
        }
        onClickCapture?.(event);
      }}
      {...props}
    >
      {/* Its content may hold what the reader looks at in place too. */}
      {typeof children === "function" ? (
        (context: StickToBottomContext) => (
          <ConversationHoldContext.Provider value={hold}>
            {children(context)}
          </ConversationHoldContext.Provider>
        )
      ) : (
        <ConversationHoldContext.Provider value={hold}>
          {children}
        </ConversationHoldContext.Provider>
      )}
    </StickToBottom.Content>
  );
};

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title,
  description,
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();

  // Jump straight to the end; a smooth scroll through a long transcript is slow.
  const handleScrollToBottom = useCallback(() => {
    scrollToBottom("instant");
  }, [scrollToBottom]);

  return (
    !isAtBottom && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full dark:bg-background dark:hover:bg-muted",
          className
        )}
        onClick={handleScrollToBottom}
        size="icon"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};

const getMessageText = (message: UIMessage): string =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

export type ConversationDownloadProps = Omit<
  ComponentProps<typeof Button>,
  "onClick"
> & {
  messages: UIMessage[];
  filename?: string;
  formatMessage?: (message: UIMessage, index: number) => string;
};

const defaultFormatMessage = (message: UIMessage): string => {
  const roleLabel =
    message.role.charAt(0).toUpperCase() + message.role.slice(1);
  return `**${roleLabel}:** ${getMessageText(message)}`;
};

export const messagesToMarkdown = (
  messages: UIMessage[],
  formatMessage: (
    message: UIMessage,
    index: number
  ) => string = defaultFormatMessage
): string => messages.map((msg, i) => formatMessage(msg, i)).join("\n\n");

export const ConversationDownload = ({
  messages,
  filename = "conversation.md",
  formatMessage = defaultFormatMessage,
  className,
  children,
  ...props
}: ConversationDownloadProps) => {
  const handleDownload = useCallback(() => {
    const markdown = messagesToMarkdown(messages, formatMessage);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [messages, filename, formatMessage]);

  return (
    <Button
      className={cn(
        "absolute top-4 right-4 rounded-full dark:bg-background dark:hover:bg-muted",
        className
      )}
      onClick={handleDownload}
      size="icon"
      type="button"
      variant="outline"
      {...props}
    >
      {children ?? <DownloadIcon className="size-4" />}
    </Button>
  );
};
