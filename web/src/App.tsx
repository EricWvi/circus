import { RouterProvider } from "react-router"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { createAppRouter } from "@/router"
import { AppearanceEffect } from "@/settings/appearance-store"

export function App({ router }: { router: ReturnType<typeof createAppRouter> }) {
  return (
    <TooltipProvider>
      {/* The signed-in user's theme, language and sizes, applied to the page. */}
      <AppearanceEffect />
      <RouterProvider router={router} />
    </TooltipProvider>
  )
}
