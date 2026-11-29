import type { HTMLAttributes, Ref } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

// Fractional layout sizes leave a pixel of slack at either end.
const slack = 1;

export type FadeEdges = { top: boolean; bottom: boolean };

// Which edges of a scroll box hide content: the top once scrolled down from it,
// the bottom while more lies below. A box whose content fits hides none.
export function fadeEdges(box: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): FadeEdges {
  return {
    top: box.scrollTop > slack,
    bottom: box.scrollTop + box.clientHeight < box.scrollHeight - slack,
  };
}

export type ScrollFadeProps = HTMLAttributes<HTMLDivElement> & {
  // Names the box for assistive technology once it scrolls and takes focus.
  label?: string;
  // The scroll box itself.
  ref?: Ref<HTMLDivElement>;
};

/*
 * A scroll box (its height capped by the caller) whose top and bottom edges fade
 * out where content is hidden past them. The fades are masks, so they work on
 * any background and theme. The content grows while it streams and when
 * highlighting replaces plain text, so sizes are watched as well as scrolling.
 * While it scrolls the box takes focus, so the keyboard can scroll it too.
 */
export const ScrollFade = ({
  className,
  children,
  label,
  ref,
  ...props
}: ScrollFadeProps) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const setBox = useCallback(
    (element: HTMLDivElement | null) => {
      boxRef.current = element;
      if (typeof ref === "function") {
        ref(element);
      } else if (ref) {
        ref.current = element;
      }
    },
    [ref]
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<FadeEdges>({ top: false, bottom: false });
  const [scrolls, setScrolls] = useState(false);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!(box && content)) {
      return;
    }
    const measure = () => {
      const next = fadeEdges(box);
      setEdges((prev) =>
        prev.top === next.top && prev.bottom === next.bottom ? prev : next
      );
      setScrolls(box.scrollHeight > box.clientHeight + slack);
    };
    measure();
    box.addEventListener("scroll", measure, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(box);
      observer.observe(content);
    }
    return () => {
      box.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, []);

  return (
    <div
      aria-label={scrolls ? label : undefined}
      className={cn(
        "scroll-fade relative overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
        className
      )}
      data-fade-bottom={edges.bottom ? "" : undefined}
      data-fade-top={edges.top ? "" : undefined}
      ref={setBox}
      role={scrolls ? "region" : undefined}
      tabIndex={scrolls ? 0 : undefined}
      {...props}
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
};
