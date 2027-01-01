import type { ReactNode } from "react";
import { useCallback, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

import { useCodeLines } from "@/components/code/use-code-lines";

import { CodeBlockBody, useFollowTail } from "./code-block";
import {
  type CodePreview,
  CodePreviewContext,
  CodePreviewRefreshContext,
  PREVIEW_ID_ATTRIBUTE,
} from "./code-preview-context";

/**
 * Lets the code blocks inside offer their enlarge button, and shows the
 * block it was pressed for in a large dialog. The dialog lives here, not in
 * the block, so it stays open while the block is rendered anew (a tool card
 * moving into its group when its turn ends). Closing it focuses the block's
 * enlarge button again, wherever that is now. While the block's code
 * changes, the dialog shows the new code, as long as the block is rendered.
 * A preview opened from elsewhere (a background task's output) is brought
 * up to date by `live` at each render instead.
 */
export const CodePreviewProvider = ({
  children,
  live,
}: {
  children: ReactNode;
  /** The preview as it is now; called at each render with the one shown. */
  live?: (preview: CodePreview) => CodePreview;
}) => {
  // Each opening is a new dialog: the wrap toggle starts off again.
  const [preview, setPreview] = useState<{
    block: CodePreview;
    opening: number;
  } | null>(null);
  // The preview stays rendered while the dialog animates out.
  const [open, setOpen] = useState(false);
  const shown = useRef<CodePreview | null>(null);
  const openPreview = useCallback((next: CodePreview) => {
    shown.current = next;
    setPreview((last) => ({ block: next, opening: (last?.opening ?? 0) + 1 }));
    setOpen(true);
  }, []);
  const refreshPreview = useCallback((id: string, code: string, plain = false) => {
    const block = shown.current;
    if (block === null || block.id !== id || (block.code === code && (block.plain ?? false) === plain)) {
      return;
    }
    const next = { ...block, code, plain };
    shown.current = next;
    setPreview((last) => (last && last.block.id === id ? { ...last, block: next } : last));
  }, []);
  // The block's enlarge button, else what the block names; else the
  // dialog's own default (what had focus before, if it is still there).
  // The block may be rendered twice (the page's conversation under the full
  // view's card, and the card's): the copy the user can reach, not the
  // inert one.
  const returnFocus = useCallback((event: Event) => {
    const block = shown.current;
    if (block === null) {
      return;
    }
    const copies = [
      ...document.querySelectorAll<HTMLElement>(
        `[${PREVIEW_ID_ATTRIBUTE}="${CSS.escape(block.id)}"]`
      ),
    ];
    const target =
      copies.find((copy) => copy.closest("[inert]") === null) ??
      copies[0] ??
      block.focusFallback?.();
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  }, []);
  return (
    <CodePreviewContext.Provider value={openPreview}>
      <CodePreviewRefreshContext.Provider value={refreshPreview}>
        {children}
      </CodePreviewRefreshContext.Provider>
      {preview && (
        <CodePreviewDialog
          key={preview.opening}
          onCloseAutoFocus={returnFocus}
          onOpenChange={setOpen}
          open={open}
          preview={live ? live(preview.block) : preview.block}
        />
      )}
    </CodePreviewContext.Provider>
  );
};

const CodePreviewDialog = ({
  preview,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  preview: CodePreview;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) => {
  const { t } = useTranslation();
  // Code still coming in (a fence streaming) isn't cached at each step.
  const lines = useCodeLines(preview.code, preview.language, {
    plain: preview.plain === true,
    cache: preview.followTail !== true,
  });
  // Off at first: long lines scroll sideways, as the code is.
  const [wrap, setWrap] = useState(false);
  const wrapId = useId();
  const [box, setBox] = useState<HTMLElement | null>(null);
  useFollowTail(box, preview.followTail === true);
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        aria-describedby={undefined}
        className="h-[calc(100dvh-2rem)] max-h-none sm:max-w-[min(96rem,calc(100%-4rem))] sm:h-[calc(100dvh-4rem)]"
        data-code-preview-dialog
        onCloseAutoFocus={onCloseAutoFocus}
        // With actions in its header (a running task's Stop), focus starts on
        // the code, not on the first of them, which a key press would use.
        onOpenAutoFocus={(event) => {
          if (preview.actions === undefined || !box) {
            return;
          }
          event.preventDefault();
          box.focus({ preventScroll: true });
        }}
      >
        {/* On a narrow screen the title has the first line to itself, and the
            actions and the wrap toggle go to the second. */}
        <DialogHeader className="flex-row flex-wrap items-center gap-x-4 gap-y-2 pr-8">
          {/* A path is cut from the start, so its file name stays in view. */}
          <DialogTitle
            className={cn(
              "min-w-0 flex-1 truncate text-left font-mono text-sm leading-normal max-sm:basis-full",
              !preview.plainTitle && "[direction:rtl]"
            )}
            title={preview.title}
          >
            <bdi dir="ltr">{preview.title}</bdi>
          </DialogTitle>
          {/* As tall as the actions it may hold (a small button), so the
              header keeps its height when they go. */}
          <div className="flex min-h-6 items-center gap-x-4">
            {preview.actions}
            <div className="flex items-center gap-2">
              <Switch
                checked={wrap}
                id={wrapId}
                onCheckedChange={setWrap}
                size="sm"
              />
              <Label className="font-normal text-muted-foreground" htmlFor={wrapId}>
                {t("session.tool.wrapLines")}
              </Label>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="min-h-0 flex-1">
          <section
            aria-label={preview.title}
            data-code-preview-body
            // Conversation content enlarged: it selects, as it does in place,
            // and is set at the content size (index.css), outside the
            // conversation's own scope as the dialog is.
            className="content-size min-h-0 flex-1 overflow-auto rounded-md border bg-background text-foreground outline-none select-text focus-visible:ring-2 focus-visible:ring-ring/50"
            // The keyboard scrolls the code once it has focus.
            ref={setBox}
            tabIndex={0}
          >
            {preview.code === "" && preview.placeholder !== undefined ? (
              <p className="p-4 text-sm text-muted-foreground" data-code-preview-placeholder>
                {preview.placeholder}
              </p>
            ) : (
              <CodeBlockBody
                // Unwrapped, the code's background spans its longest line.
                className={wrap ? "min-h-full" : "min-h-full w-max min-w-full"}
                showLineNumbers={preview.showLineNumbers}
                lines={lines}
                wrap={wrap}
              />
            )}
          </section>
          {preview.notes}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
};
