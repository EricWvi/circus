import { ArrowLeftIcon, ChevronRightIcon, FolderIcon, FolderOpenIcon, TriangleAlertIcon } from "lucide-react"
import { useEffect, useState, type CSSProperties } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { loadedEntries, useFolderEntries, useLibraryItem } from "@/api/library-hooks"
import type { FolderEntry } from "@/api/types"
import { SidebarTop } from "@/components/nav/sidebar-top"
import { rowStates } from "@/components/nav/styles"
import { Button } from "@/components/ui/button"
import {
  SidebarContent,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  useSidebar,
} from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { folderPath, LIBRARY_PATH } from "@/lib/library"
import { cn } from "@/lib/utils"

/** How far each level of the tree is indented, in px, down to the deepest indented level (deeper ones line up with it). */
const INDENT = 12
const MAX_INDENTED_DEPTH = 10

/** Where a row at `depth` starts, in px. */
const indentOf = (depth: number) => 8 + Math.min(depth, MAX_INDENTED_DEPTH) * INDENT

/** How many pages of one level the tree reads on its own to reach the open directory. */
const MAX_PAGES_TOWARD_OPEN = 10

/** The directory under `path` on the way down to `current`, if `current` is below `path`. */
function towardOpen(path: string, current: string): string | undefined {
  const rest = path === "" ? current : current.startsWith(`${path}/`) ? current.slice(path.length + 1) : ""
  if (rest === "") return undefined
  const segment = rest.split("/")[0]!
  return path === "" ? segment : `${path}/${segment}`
}

/** `directory` and every directory above it ("a", "a/b", "a/b/c"), added to `open`. */
function withAncestors(open: ReadonlySet<string>, directory: string): Set<string> {
  const next = new Set(open)
  const segments = directory === "" ? [] : directory.split("/")
  segments.forEach((_, i) => next.add(segments.slice(0, i + 1).join("/")))
  return next
}

/**
 * A Library folder's directories, for the sidebar beside the rail: a row
 * back to the Library, then the folder and its directories as a tree, each
 * level read when it is first opened. The open directory is marked, and it
 * and the directories above it are opened whenever it changes. A click on a
 * directory opens it in the page; the chevron only opens or closes it here.
 */
export function FolderTree({ itemId, directory }: { itemId: string; directory: string }) {
  const { t } = useTranslation()
  const { isMobile, setOpenMobile } = useSidebar()
  const item = useLibraryItem(itemId)
  const folder = item.data?.kind === "folder" ? item.data : undefined
  const [open, setOpen] = useState(() => withAncestors(new Set(), directory))
  // When another directory opens (from the page, say), show it.
  const [shown, setShown] = useState(directory)
  if (shown !== directory) {
    setShown(directory)
    setOpen((prev) => withAncestors(prev, directory))
  }
  const toggle = (path: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (!next.delete(path)) next.add(path)
      return next
    })
  const leave = () => isMobile && setOpenMobile(false)
  const atTop = directory === ""

  return (
    <>
      <SidebarTop />
      <SidebarHeader className="px-2 pt-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild className={`text-muted-foreground ${rowStates}`}>
              <Link to={LIBRARY_PATH} data-folder-tree-back onClick={leave}>
                <ArrowLeftIcon />
                <span>{t("sidebar.library")}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="pt-0">
          <nav aria-label={t("library.folder.tree")}>
            <SidebarMenu data-folder-tree={itemId}>
              {item.isPending && <SidebarMenuSkeleton />}
              {folder && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild isActive={atTop} className={rowStates}>
                    <Link
                      to={folderPath(itemId)}
                      aria-current={atTop ? "page" : undefined}
                      title={folder.name}
                      data-tree-dir=""
                      onClick={leave}
                    >
                      <FolderOpenIcon />
                      <span className="font-medium">{folder.name}</span>
                    </Link>
                  </SidebarMenuButton>
                  <Level
                    itemId={itemId}
                    path=""
                    depth={0}
                    open={open}
                    current={directory}
                    toggle={toggle}
                    leave={leave}
                  />
                </SidebarMenuItem>
              )}
            </SidebarMenu>
          </nav>
        </SidebarGroup>
      </SidebarContent>
    </>
  )
}

interface LevelProps {
  itemId: string
  /** The directory whose subdirectories this level lists ("" for the folder's top). */
  path: string
  depth: number
  /** The directories opened in the tree. */
  open: ReadonlySet<string>
  /** The directory the page shows. */
  current: string
  toggle: (path: string) => void
  /** Called as a row's link is followed (closes the phone's drawer). */
  leave: () => void
}

/** One directory's subdirectories, read when shown; the page's listing of the same directory shares the read. */
function Level({ itemId, path, depth, ...rest }: LevelProps) {
  const { t } = useTranslation()
  const entries = useFolderEntries(itemId, path)
  const dirs = directoriesOf(entries.data)
  const pad = { paddingLeft: indentOf(depth) + 20 } satisfies CSSProperties
  // In a level of more than a page, the way down to the open directory may
  // be past the pages read: read on until it shows, within a bound.
  const way = towardOpen(path, rest.current)
  const wayMissing = way !== undefined && dirs !== undefined && !dirs.some((d) => d.path === way)
  const pages = entries.data?.pages.length ?? 0
  const { hasNextPage, isFetching, fetchNextPage } = entries
  useEffect(() => {
    if (wayMissing && hasNextPage && !isFetching && pages < MAX_PAGES_TOWARD_OPEN) void fetchNextPage()
  }, [wayMissing, hasNextPage, isFetching, pages, fetchNextPage])
  if (entries.isError && !dirs) {
    return (
      <p role="alert" className="flex items-center gap-1.5 py-1 pr-2 text-xs text-muted-foreground" style={pad}>
        <TriangleAlertIcon className="size-3 shrink-0 text-destructive" aria-hidden />
        <span className="min-w-0">{t("library.folder.loadFailed")}</span>
        <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => void entries.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </p>
    )
  }
  if (!dirs) return <SidebarMenuSkeleton style={pad} aria-busy="true" />
  if (dirs.length === 0 && !entries.hasNextPage) return null
  return (
    <ul className="flex flex-col">
      {dirs.map((d) => (
        <DirectoryRow key={d.path} itemId={itemId} entry={d} depth={depth} {...rest} />
      ))}
      {entries.hasNextPage && (
        <li>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            style={pad}
            disabled={entries.isFetching}
            onClick={() => void entries.fetchNextPage()}
          >
            {entries.isFetchingNextPage && <Spinner aria-hidden />}
            {t("library.items.loadMore")}
          </Button>
        </li>
      )}
    </ul>
  )
}

function directoriesOf(data: Parameters<typeof loadedEntries>[0]): FolderEntry[] | undefined {
  return loadedEntries(data)?.filter((e) => e.directory)
}

function DirectoryRow({
  itemId,
  entry,
  depth,
  open,
  current,
  toggle,
  leave,
}: Omit<LevelProps, "path"> & { entry: FolderEntry }) {
  const { t } = useTranslation()
  const isOpen = open.has(entry.path)
  const isCurrent = entry.path === current
  // The same read as the level below: once it is known to have no subdirectories, there is nothing to open.
  const below = useFolderEntries(itemId, entry.path, { enabled: isOpen })
  const leaf = !below.hasNextPage && directoriesOf(below.data)?.length === 0
  const left = indentOf(depth)
  return (
    <li data-tree-item={entry.path} className="relative">
      <SidebarMenuButton asChild isActive={isCurrent} className={rowStates} style={{ paddingLeft: left + 20 }}>
        <Link
          to={folderPath(itemId, entry.path)}
          aria-current={isCurrent ? "page" : undefined}
          title={entry.name}
          data-tree-dir={entry.path}
          onClick={leave}
        >
          <FolderIcon className="text-muted-foreground" />
          <span>{entry.name}</span>
        </Link>
      </SidebarMenuButton>
      {!leaf && (
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={t(isOpen ? "library.folder.collapseDirectory" : "library.folder.expandDirectory", {
            name: entry.name,
          })}
          className="absolute top-1.5 flex size-5 items-center justify-center rounded-md text-muted-foreground outline-hidden ring-sidebar-ring hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2"
          style={{ left: left - 2 }}
          onClick={() => toggle(entry.path)}
        >
          <ChevronRightIcon className={cn("size-4 transition-transform", isOpen && "rotate-90")} />
        </button>
      )}
      {isOpen && <Level itemId={itemId} path={entry.path} depth={depth + 1} open={open} current={current} toggle={toggle} leave={leave} />}
    </li>
  )
}
