"use client";

import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleStopIcon,
  ClockIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { isValidElement, useId } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";

import { CodeBlock, type CodeBlockPreview } from "./code-block";

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Collapsible
    className={cn("group not-prose mb-4 w-full rounded-md border", className)}
    {...props}
  />
);

export type ToolPart = ToolUIPart | DynamicToolUIPart;

/**
 * The states a tool header shows: the AI SDK's but `input-streaming` (tool
 * input is never streamed here), plus `output-interrupted` for a call that
 * was stopped or cut off before it finished.
 */
export type ToolState = Exclude<ToolPart["state"], "input-streaming"> | "output-interrupted";

export type ToolHeaderProps = {
  title?: string;
  // The title with something pressable in it (a file's name), shown in
  // place of `title`, which still names the toggle. The toggle then lies
  // under the whole row beside what the row shows, so that nothing
  // interactive is nested in it.
  richTitle?: ReactNode;
  className?: string;
  // False for a card that is always open: the header is no toggle.
  collapsible?: boolean;
  // Shown instead of the state's badge (a background task's status).
  badge?: ReactNode;
} & (
  | { type: ToolUIPart["type"]; state: ToolState; toolName?: never }
  | {
      type: DynamicToolUIPart["type"];
      state: ToolState;
      toolName: string;
    }
);

const statusLabels = {
  "approval-requested": "session.tool.states.approvalRequested",
  "approval-responded": "session.tool.states.approvalResponded",
  "input-available": "session.tool.states.running",
  "output-available": "session.tool.states.completed",
  "output-denied": "session.tool.states.denied",
  "output-error": "session.tool.states.error",
  "output-interrupted": "session.tool.states.interrupted",
} as const satisfies Record<ToolState, string>;

const statusIcons: Record<ToolState, ReactNode> = {
  "approval-requested": <ClockIcon className="size-4 text-foreground" />,
  "approval-responded": <CheckCircleIcon className="size-4 text-muted-foreground" />,
  "input-available": <ClockIcon className="size-4 animate-pulse" />,
  "output-available": <CheckCircleIcon className="size-4 text-muted-foreground" />,
  "output-denied": <XCircleIcon className="size-4 text-muted-foreground" />,
  "output-error": <XCircleIcon className="size-4 text-destructive" />,
  "output-interrupted": <CircleStopIcon className="size-4 text-muted-foreground" />,
};

export const getStatusBadge = (status: ToolState, t: TFunction) => (
  <Badge className="shrink-0 gap-1.5 rounded-full text-xs" variant="secondary">
    {statusIcons[status]}
    {t(statusLabels[status])}
  </Badge>
);

/**
 * A title with a pressable name in it, cut with an ellipsis: clipped, not
 * hidden, so that focusing the name doesn't scroll the text (a hidden
 * overflow scrolls to what takes focus), with room for its focus ring.
 */
const fileTitleClass =
  "min-w-0 overflow-clip text-ellipsis whitespace-nowrap [overflow-clip-margin:4px]";

export const ToolHeader = ({
  className,
  title,
  richTitle,
  type,
  state,
  toolName,
  collapsible = true,
  badge,
  ...props
}: ToolHeaderProps) => {
  const { t } = useTranslation();
  const baseId = useId();
  const derivedName =
    type === "dynamic-tool" ? toolName : type.split("-").slice(1).join("-");
  const badgeId = `${baseId}badge`;
  const heading = (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2",
        richTitle !== undefined && collapsible && "pointer-events-none"
      )}
    >
      <WrenchIcon className="size-4 shrink-0 text-muted-foreground" />
      {/* With a pressable name the title clips rather than hides what
          doesn't fit: focusing the name must not scroll the title's text. */}
      <span
        className={cn(
          "font-medium text-sm",
          richTitle !== undefined ? fileTitleClass : "truncate"
        )}
      >
        {richTitle ?? title ?? derivedName}
      </span>
      <span id={badgeId} className="contents">
        {badge ?? getStatusBadge(state, t)}
      </span>
    </div>
  );

  if (richTitle !== undefined && collapsible) {
    // The toggle covers the row from under it; what the row shows lets the
    // pointer through, but for the pressable part of the title above it.
    // The toggle is named by the plain title and the badge, as its own
    // content names it otherwise.
    const nameId = `${baseId}name`;
    return (
      <div
        className={cn(
          "relative flex w-full items-center justify-between gap-4 p-3",
          className
        )}
        data-tool-header
      >
        <CollapsibleTrigger
          className="absolute inset-0"
          aria-labelledby={`${nameId} ${badgeId}`}
          {...props}
        />
        <span id={nameId} hidden>
          {title ?? derivedName}
        </span>
        {heading}
        <ChevronDownIcon className="pointer-events-none size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </div>
    );
  }

  if (!collapsible) {
    return (
      <div
        className={cn("flex w-full items-center gap-4 p-3", className)}
        {...props}
      >
        {heading}
      </div>
    );
  }
  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full items-center justify-between gap-4 p-3",
        className
      )}
      {...props}
    >
      {heading}
      <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </CollapsibleTrigger>
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 space-y-4 p-4 text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
      className
    )}
    {...props}
  />
);

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolPart["input"];
};

export const ToolInput = ({ className, input, ...props }: ToolInputProps) => {
  const { t } = useTranslation();
  return (
    <div className={cn("space-y-2 overflow-hidden", className)} {...props}>
      <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {t("session.tool.parameters")}
      </h4>
      <div className="rounded-md bg-muted/50">
        <CodeBlock code={JSON.stringify(input, null, 2)} language="json" />
      </div>
    </div>
  );
};

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  errorText: ToolPart["errorText"];
  // Offers to enlarge the output when it doesn't fit.
  preview?: CodeBlockPreview;
};

export const ToolOutput = ({
  className,
  output,
  errorText,
  preview,
  ...props
}: ToolOutputProps) => {
  const { t } = useTranslation();
  if (!(output || errorText)) {
    return null;
  }

  let Output = <div>{output as ReactNode}</div>;

  if (typeof output === "object" && !isValidElement(output)) {
    Output = (
      <CodeBlock
        capHeight
        code={JSON.stringify(output, null, 2)}
        language="json"
        preview={preview}
        scrollLabel={t("session.tool.result")}
      />
    );
  } else if (typeof output === "string") {
    Output = (
      <CodeBlock
        capHeight
        code={output}
        language="json"
        preview={preview}
        scrollLabel={t("session.tool.result")}
      />
    );
  }

  return (
    <div className={cn("space-y-2", className)} {...props}>
      <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {errorText ? t("session.tool.error") : t("session.tool.result")}
      </h4>
      <div
        className={cn(
          "overflow-x-auto rounded-md text-xs [&_table]:w-full",
          errorText
            ? "bg-destructive/10 text-destructive"
            : "bg-muted/50 text-foreground"
        )}
      >
        {errorText && (
          <pre className="font-mono whitespace-pre-wrap">{errorText}</pre>
        )}
        {Output}
      </div>
    </div>
  );
};
