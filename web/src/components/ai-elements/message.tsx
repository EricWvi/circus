"use client";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CodePathsHere } from "@/components/files/code-paths";
import { MessageLink } from "@/components/library/message-link";
import {
  IssueProjectContext,
  IssueRefResolverContext,
} from "@/components/issues/issue-context";
import { IssueRefElement } from "@/components/issues/issue-ref";
import { useIssueRefs } from "@/components/issues/use-issue-refs";
import { RefPreviewLayer, refStyles } from "@/components/ledger/decision-ref";
import { ISSUE_REF_TAG } from "@/lib/ledger-markdown";
import { useStreamdownTranslations } from "@/i18n/streamdown";
import { messageRehypePlugins } from "@/lib/message-markdown";
import { cn } from "@/lib/utils";
import { cjk } from "@streamdown/cjk";
import { math } from "@/lib/markdown-math";
import { mermaid } from "@streamdown/mermaid";
import type { UIMessage } from "ai";
import type { ComponentProps, HTMLAttributes, ReactNode } from "react";
import { memo, useContext } from "react";
import { Streamdown } from "streamdown";

import { codeComponentsWithDiagrams } from "./markdown-code";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full flex-col gap-2",
      from === "user" ? "is-user ml-auto max-w-[85%] justify-end" : "is-assistant max-w-[95%]",
      className
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "is-user:dark flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-sm",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:bg-secondary group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
      "group-[.is-assistant]:text-foreground",
      className
    )}
    // Paths in it open on ⌘/Ctrl+click where the page listens (a main session's: `TextPathLinks`),
    // and its inline code that is a path on a plain click (`CodePathsHere`).
    data-text-paths
    {...props}
  >
    <CodePathsHere>{children}</CodePathsHere>
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({
  className,
  children,
  ...props
}: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => {
  const button = (
    <Button size={size} type="button" variant={variant} {...props}>
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent>
            <p>{tooltip}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
};

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const streamdownPlugins = { cjk, math, mermaid };
// Library references show as chips; other circus links as text; "#12"
// links to an issue of the session's project (`IssueProjectContext`).
const messageComponents = {
  ...codeComponentsWithDiagrams,
  a: MessageLink,
  [ISSUE_REF_TAG]: IssueRefElement,
} as unknown as NonNullable<MessageResponseProps["components"]>;
const rehypePlugins = messageRehypePlugins as unknown as NonNullable<
  MessageResponseProps["rehypePlugins"]
>;

export const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => {
    const translations = useStreamdownTranslations();
    const projectId = useContext(IssueProjectContext);
    const markdown = (
      <Streamdown
        className={cn(
          "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          projectId !== null && refStyles,
          className
        )}
        plugins={streamdownPlugins}
        translations={translations}
        components={messageComponents}
        rehypePlugins={rehypePlugins}
        {...props}
      />
    );
    // Outside a project (and its router) "#12" stays text.
    if (projectId === null) return markdown;
    return <IssueRefs projectId={projectId}>{markdown}</IssueRefs>;
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating
);

MessageResponse.displayName = "MessageResponse";

/** Around a message in a project: its "#12" are looked up, link and preview. */
const IssueRefs = ({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) => {
  const issueRefs = useIssueRefs(projectId);
  return (
    <IssueRefResolverContext.Provider value={issueRefs}>
      <RefPreviewLayer className="contents">{children}</RefPreviewLayer>
    </IssueRefResolverContext.Provider>
  );
};

export type MessageToolbarProps = ComponentProps<"div">;

export const MessageToolbar = ({
  className,
  children,
  ...props
}: MessageToolbarProps) => (
  <div
    className={cn(
      "mt-4 flex w-full items-center justify-between gap-4",
      className
    )}
    {...props}
  >
    {children}
  </div>
);
