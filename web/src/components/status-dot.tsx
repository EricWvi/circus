import { FolderSyncIcon, FolderXIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import type { WorkspaceStatus } from "@/api/types"
import type { SessionState } from "@/lib/types"
import { unreadTakesMark, type SessionAttention } from "@/lib/session-state"
import { folderMarkKey } from "@/lib/workspace"
import { cn } from "@/lib/utils"

// The mono theme is greyscale, so states differ by shape, fill and motion.
// Only "broken" and "failed" use a hue (the theme's destructive color):
// broken fills it, a failed turn rings it.
//
// The marks are sized to look the same size, not to measure the same: a
// solid dot is 8px, a hollow ring 9px (an outline looks smaller than a fill
// of its size), and the diamond a 6px square on its corner inside a 2.5px
// halo.
function Glyph({ state }: { state: SessionState }) {
  switch (state) {
    case "running":
      return (
        <>
          {/* Without motion the pulse stands still as a halo, which is what tells a running session from an unread one. */}
          <span className="absolute inset-0 animate-ping rounded-full [animation-duration:1.5s] bg-foreground/40 motion-reduce:scale-150 motion-reduce:animate-none motion-reduce:bg-foreground/25" />
          <span className="relative size-2 rounded-full bg-foreground" />
        </>
      )
    case "awaiting_approval":
    case "awaiting_answer":
      return (
        <span className="size-1.5 rotate-45 bg-foreground ring-[2.5px] ring-foreground/20" />
      )
    case "queued":
      return (
        <span className="flex size-[9px] items-center justify-center rounded-full border border-muted-foreground">
          <span className="size-[3px] rounded-full bg-muted-foreground" />
        </span>
      )
    case "idle":
    case "read_only":
      return <span className="size-[9px] rounded-full border border-muted-foreground/70" />
    case "interrupted":
      return (
        <span className="size-[9px] rounded-full border border-muted-foreground bg-[linear-gradient(90deg,var(--color-muted-foreground)_50%,transparent_50%)]" />
      )
    case "failed":
      return <span className="size-[9px] rounded-full border-[1.5px] border-destructive" />
    case "broken":
      return <span className="size-2 rounded-full bg-destructive" />
  }
}

export function StatusDot({ state, className }: { state: SessionState; className?: string }) {
  const { t } = useTranslation()
  return (
    <span
      className={cn("relative inline-flex size-2.5 shrink-0 items-center justify-center", className)}
      role="img"
      aria-label={t(`status.${state}`)}
      title={t(`status.${state}`)}
      data-state={state}
    >
      <Glyph state={state} />
    </span>
  )
}

/**
 * Before a session in a list, one mark, by what matters most: while its
 * folder isn't ready the folder's mark (a session doesn't run until its
 * folder is ready, so its own state says less than the folder's then);
 * else its state; an unread session that is only idle shows the unread dot
 * in the state's place instead of the idle ring.
 */
export function SessionMark({
  state,
  workspace,
  unread = false,
}: {
  state: SessionState
  workspace: WorkspaceStatus | undefined
  unread?: boolean
}) {
  const { t } = useTranslation()
  if (folderMarkKey(workspace, state)) {
    return (
      <>
        <WorkspaceMark workspace={workspace} state={state} />
        {unread && <span className="sr-only" data-unread>{t("sessionList.unread")}</span>}
      </>
    )
  }
  if (unread && unreadTakesMark(state)) {
    return (
      <span className="inline-flex size-2.5 shrink-0 items-center justify-center" data-state={state}>
        <UnreadDot />
      </span>
    )
  }
  return (
    <>
      <StatusDot state={state} />
      {unread && <span className="sr-only" data-unread>{t("sessionList.unread")}</span>}
    </>
  )
}

/**
 * In place of a session's state dot while its folder isn't ready: a folder
 * being prepared (pending or preparing), or one that failed (the theme's
 * destructive color, like a broken session). Nothing otherwise. It takes
 * the dot's room, and its 13px icon reaches 1.5px past it on each side, so
 * the title beside it stays where it is when the dot takes over.
 */
function WorkspaceMark({
  workspace,
  state,
  className,
}: {
  workspace: WorkspaceStatus | undefined
  state: SessionState
  className?: string
}) {
  const { t } = useTranslation()
  const key = folderMarkKey(workspace, state)
  if (!workspace || !key) return null
  const failed = workspace.state === "failed"
  const label = t(key)
  const Icon = failed ? FolderXIcon : FolderSyncIcon
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-workspace={workspace.state}
      className={cn(
        "inline-flex size-2.5 shrink-0 items-center justify-center",
        failed ? "text-destructive" : "text-muted-foreground",
        className,
      )}
    >
      <Icon className="size-[13px] shrink-0" aria-hidden />
    </span>
  )
}

/**
 * A device's link state in the same vocabulary: online is a solid dot (like
 * a running session, without the pulse), offline a hollow ring (like idle).
 */
export function DeviceStatusDot({ online, className }: { online: boolean; className?: string }) {
  const { t } = useTranslation()
  const label = t(online ? "devices.online" : "devices.offline")
  return (
    <span
      className={cn("relative inline-flex size-2.5 shrink-0 items-center justify-center", className)}
      role="img"
      aria-label={label}
      title={label}
      data-online={online}
    >
      {online ? (
        <span className="size-2 rounded-full bg-foreground" />
      ) : (
        <span className="size-[9px] rounded-full border border-muted-foreground/70" />
      )}
    </span>
  )
}

/**
 * An unread session's mark where its state is only idle: a solid dot in the
 * state dot's place, the size of a state's. A running session's dot differs
 * by its pulse, or by its halo where motion is reduced.
 */
export function UnreadDot({ className }: { className?: string }) {
  const { t } = useTranslation()
  const label = t("sessionList.unread")
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-unread-dot
      className={cn("size-2 shrink-0 rounded-full bg-foreground", className)}
    />
  )
}

/**
 * What a session on screen wants, where a list would mark it (the full
 * view's pinned tab, its floating composer's corner button): the state's
 * own mark while it waits for the user or runs, the unread dot while it
 * has output not seen, nothing otherwise. The marks take one room.
 */
export function AttentionMark({ attention }: { attention: SessionAttention | null }) {
  if (attention === null) return null
  if (attention === "unread") {
    return (
      <span className="inline-flex size-2.5 shrink-0 items-center justify-center" data-attention="unread">
        <UnreadDot />
      </span>
    )
  }
  return <StatusDot state={attention} />
}
