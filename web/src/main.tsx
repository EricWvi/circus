import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { startBackend } from "./api/backend"
import { ApiProvider } from "./api/provider"
import { createQueryClient } from "./api/query-client"
import { App } from "./App"
import { installOverlayScrollbars } from "./lib/overlay-scrollbars"
import { createAppRouter } from "./router"
import { startAppearance } from "./settings/appearance-store"
import "./index.css"

// The default appearance (the system's theme and language) holds from the
// first render until the signed-in user's arrives (see App).
startAppearance()
// Thin overlay thumbs where scrollbars take width, as on Windows.
installOverlayScrollbars()

// The router is created after the backend has started: the mock handles its
// URL switches first (see api/backend.ts).
void startBackend().then((backend) => {
  const queryClient = createQueryClient()
  const router = createAppRouter()
  // Another tab changed the mock server's data: refetch, as a pushed update would.
  backend.onExternalChange(() => void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "auth" }))

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ApiProvider client={backend.client} queryClient={queryClient}>
        <App router={router} />
      </ApiProvider>
    </StrictMode>,
  )
})
