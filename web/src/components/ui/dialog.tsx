import * as React from "react"
import { cn } from "cn"
import { Dialog as DialogPrimitive } from "radix-ui"

import { Button } from "@/components/ui/button"
import { XIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

/*
 * A dialog's vertical spacing, all of it, set here and nowhere else:
 *
 *   padding              20px at the top and sides, 12px under the buttons
 *   title → description  12px
 *   paragraph → paragraph 8px, in a description
 *   header → body        16px, and 16px between the body's blocks
 *   → buttons            12px above the footer, from the header or the body
 *
 * Each part spaces itself from the part above it with its own margin, so a
 * dialog lays out the same whether its parts sit in DialogContent or in a
 * DialogForm, and a missing body leaves the header 12px above the buttons.
 *
 * A dialog is DialogHeader, then DialogBody with every block of content in
 * it, then DialogFooter. Don't put gap-* or margins on DialogContent,
 * DialogForm or between those parts: change the values here instead. Use
 * DialogForm when the footer's submit button submits the form (Enter in a
 * field too); a form around one field inside the body doesn't need it.
 * A dialog taller than the window scrolls as a whole.
 *
 * A pane (`DialogContent pane`) holds a view that scrolls on its own across
 * the dialog's whole width, edge to edge (an agent's conversation): the
 * dialog has no padding, its header pads itself (one or two rows, the
 * first one centered on the close button) and its body fills the rest.
 * Under 768px it is a full-screen sheet. The dialog sets its own size.
 */
const spacing = {
  content: "px-5 pt-5 pb-3",
  header: "gap-3",
  paragraphs: "[&>p+p]:mt-2",
  body: "mt-4 gap-4",
  footer: "mt-3",
  pane: {
    content: "p-0",
    header: "gap-0.5 pt-3 pr-12 pb-2 pl-5",
    body: "min-h-0 flex-1",
  },
}

/** A pane's phone form: the whole window. */
const paneSheet =
  "max-md:top-0 max-md:left-0 max-md:h-dvh max-md:max-h-none max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:ring-0"

/** Whether the parts are a pane's. */
const PaneContext = React.createContext(false)

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  pane = false,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** A pane: see `spacing` above. */
  pane?: boolean
}) {
  const { t } = useTranslation()
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl bg-popover text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          pane ? cn(spacing.pane.content, "overflow-hidden", paneSheet) : spacing.content,
          className
        )}
        {...props}
      >
        <PaneContext.Provider value={pane}>{children}</PaneContext.Provider>
        {showCloseButton && (
          <DialogPrimitive.Close data-slot="dialog-close" asChild>
            <Button
              variant="ghost"
              className="absolute top-3 right-3"
              size="icon-sm"
            >
              <XIcon
              />
              <span className="sr-only">{t("common.close")}</span>
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

/** The title, then the description. */
function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  const pane = React.useContext(PaneContext)
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col", pane ? spacing.pane.header : spacing.header, className)}
      {...props}
    />
  )
}

/**
 * Everything between the header and the footer, as a column of blocks.
 * With nothing in it (a failure that isn't there) it takes no space.
 */
function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
  const pane = React.useContext(PaneContext)
  return (
    <div
      data-slot="dialog-body"
      className={cn("flex min-w-0 flex-col empty:hidden", pane ? spacing.pane.body : spacing.body, className)}
      {...props}
    />
  )
}

/**
 * A dialog whose parts are a form's: the form takes the dialog's place as
 * the column the header, the body and the footer stand in, and adds no
 * spacing of its own.
 */
function DialogForm({ className, ...props }: React.ComponentProps<"form">) {
  return (
    <form
      data-slot="dialog-form"
      className={cn("flex min-w-0 flex-col", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        spacing.footer,
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">{t("common.close")}</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-base leading-snug font-medium",
        className
      )}
      {...props}
    />
  )
}

/**
 * What the dialog is about: a line of text, or several paragraphs as `<p>`s,
 * which it spaces. With `asChild` it is its child instead (a list).
 */
function DialogDescription({
  className,
  asChild = false,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      asChild
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        spacing.paragraphs,
        className
      )}
      {...props}
    >
      {asChild ? children : <div>{children}</div>}
    </DialogPrimitive.Description>
  )
}

export {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
