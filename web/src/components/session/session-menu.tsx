import { EllipsisIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"

import { DeleteSessionDialog, type DeleteSessionTarget } from "./delete-session-dialog"

/** The session header's actions: deleting the session, after confirming. */
export function SessionMenu({ target }: { target: DeleteSessionTarget }) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  const change = (open: boolean) => {
    onOpenChange(open)
    setConfirming(open)
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild {...menuFocus.trigger}>
          <Button ref={triggerRef} variant="ghost" size="icon-sm" aria-label={t("session.actions")}>
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-44" {...menuFocus.content}>
          <DropdownMenuItem variant="destructive" onSelect={() => change(true)}>
            {t("session.delete.menu")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteSessionDialog
        open={confirming}
        onOpenChange={change}
        target={target}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}
