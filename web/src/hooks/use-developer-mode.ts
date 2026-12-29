import { useCurrentUser } from "@/api/hooks"

/**
 * Whether the signed-in user has developer mode on. For code that only
 * decides (what to work out, what to keep, whether a clock ticks); what
 * developer mode shows goes through `DevOnly` (`components/dev-only.tsx`).
 */
export function useDeveloperMode(): boolean {
  return useCurrentUser().user?.developerMode ?? false
}

/**
 * Whether `DevOnly` marks what it shows, so that someone reviewing the UI
 * sees what ordinary users don't get. Only the mock build marks it:
 * VITE_CIRCUS_BACKEND is a constant in the bundle, so a server build has
 * none of the marking.
 */
export const MARK_DEV_ONLY = import.meta.env.VITE_CIRCUS_BACKEND === "mock"
