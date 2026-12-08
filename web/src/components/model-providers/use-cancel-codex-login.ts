import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef, useState } from "react"

import { useClient } from "@/api/context"
import { isApiError } from "@/api/errors"
import { queryKeys } from "@/api/query-client"
import { isTerminal } from "@/lib/codex-login"

/** How long a cancel from the provider's row follows the attempt to its end before leaving it to the list's polling. */
const CANCEL_FOLLOW_MS = 30_000

/**
 * Cancels a ChatGPT provider's attempt in flight from its row (no dialog
 * follows it there), then follows it to its end, for a while, so the row
 * shows the account as it is then rather than at the list's next read.
 * An attempt already gone is no failure; a failure is told with the
 * loginId it was for (`failedFor`), so it goes once that attempt does.
 */
export function useCancelCodexLogin(providerId: string) {
  const client = useClient()
  const queryClient = useQueryClient()
  const [canceling, setCanceling] = useState(false)
  /** The loginId whose cancel failed; empty when none did. */
  const [failedFor, setFailedFor] = useState("")
  const following = useRef<AbortController | null>(null)
  useEffect(() => () => following.current?.abort(), [])
  const cancel = async (loginId: string) => {
    following.current?.abort()
    const controller = new AbortController()
    following.current = controller
    const timer = window.setTimeout(() => controller.abort(), CANCEL_FOLLOW_MS)
    setCanceling(true)
    setFailedFor("")
    try {
      const login = await client.modelProviders.cancelCodexLogin({ providerId, loginId })
      if (!isTerminal(login.state)) {
        try {
          for await (const snapshot of client.modelProviders.watchCodexLogin({ providerId, loginId, signal: controller.signal })) {
            if (isTerminal(snapshot.state)) break
          }
        } catch {
          // The cancel was sent; the list's next read shows how the attempt ended.
        }
      }
    } catch (e) {
      if (!isApiError(e, "not_found")) setFailedFor(loginId)
    } finally {
      window.clearTimeout(timer)
      controller.abort()
      // Canceling until the list says how the account is now: the row
      // doesn't offer the ended attempt's buttons again meanwhile.
      await queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
      if (following.current === controller) {
        following.current = null
        setCanceling(false)
      }
    }
  }
  return { cancel, canceling, failedFor }
}
