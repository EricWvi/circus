import { createContext } from "react"

import type { ResolvedRef } from "@/components/ledger/ledger-context"

/** The project "#12" refers into; null where references stay text. */
export const IssueProjectContext = createContext<string | null>(null)

export interface IssueRefResolver {
  /**
   * Called by each reference as it renders (the `issue-ref` elements the
   * rehype plugin made), so the body looks up exactly the issues it links.
   */
  collect(number: number): void
  /** What "#<number>" in the body being rendered is. O(1). */
  resolve(number: number): ResolvedRef
}

/** Resolves the issue references of the body being rendered; null outside one. */
export const IssueRefResolverContext = createContext<IssueRefResolver | null>(null)
