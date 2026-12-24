/**
 * A button or link of the icon rail, as tall as its section icons: lit while
 * it is the page's section or the popup it opens is open.
 */
export const railItem =
  "relative flex h-10 w-full items-center justify-center text-muted-foreground outline-hidden ring-sidebar-ring ring-inset hover:text-sidebar-foreground focus-visible:ring-2 aria-[current=page]:text-sidebar-foreground aria-expanded:text-sidebar-foreground [&_svg]:size-5"

/** A sidebar row's hover and selected states; hover is half the strength of selected. */
export const rowStates =
  "hover:bg-sidebar-foreground/5 active:bg-sidebar-foreground/5 data-active:bg-sidebar-foreground/10 data-active:hover:bg-sidebar-foreground/10"
