import { SidebarTrigger } from "@/components/ui/sidebar"

/**
 * The title of a page without a header bar, at the top of its content
 * column. `subtitle` names what the page belongs to (a project), in small
 * text beside the title. On a phone, the drawer's toggle stands before the
 * title; see docs/design/pages.md.
 */
export function PageTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <SidebarTrigger className="-ml-2 md:hidden" />
      <div className="flex min-w-0 items-baseline gap-3">
        <h1 className="max-w-full shrink-0 truncate text-2xl font-semibold">{title}</h1>
        {subtitle && <p className="min-w-0 truncate text-sm text-muted-foreground">{subtitle}</p>}
      </div>
    </div>
  )
}

/**
 * The drawer's toggle alone, for a page without a header bar or a title: on
 * a phone it stands where the title's would, at the top left of the content
 * column. Nothing on a wide screen, where the sidebar has its own button.
 */
export function PageSidebarToggle() {
  return (
    <div className="flex md:hidden">
      <SidebarTrigger className="-ml-2" />
    </div>
  )
}
