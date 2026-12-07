// "#12" in a body: a link to that issue of the project being shown, with a
// preview on hover or focus (`RefPreviewLayer` in `ledger/decision-ref.tsx`
// handles both kinds of reference). Each body reads the issues it links
// once (`use-issue-refs.ts`), so a reference to an issue that doesn't exist
// shows as muted text.

import { useContext, type ReactNode } from "react"

import { REF_CLASS } from "@/components/ledger/decision-ref"

import { IssueRefResolverContext } from "./issue-context"

const PENDING = { kind: "pending" } as const

/**
 * One reference: a plain anchor (its href says which issue), muted text
 * when the issue doesn't exist, or plain text until that is known or
 * outside a project.
 */
export function IssueRefTag({ number, children }: { number: number; children: ReactNode }) {
  const resolver = useContext(IssueRefResolverContext)
  resolver?.collect(number)
  const resolved = resolver?.resolve(number) ?? PENDING
  if (resolved.kind === "pending") return <>{children}</>
  if (resolved.kind === "missing") {
    return (
      <span className="text-muted-foreground" title={resolved.title}>
        {children}
      </span>
    )
  }
  return (
    <a href={resolved.href} className={REF_CLASS}>
      {children}
    </a>
  )
}

/** The custom element the rehype plugins make, as Streamdown hands it over. */
export function IssueRefElement(props: Record<string, unknown> & { children?: ReactNode }) {
  const number = Number(props["data-number"])
  return <IssueRefTag number={number}>{props.children}</IssueRefTag>
}
