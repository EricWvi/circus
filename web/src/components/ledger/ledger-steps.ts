import { useInTab } from "@/components/project-pages/place"

/**
 * The classes that make the Ledger's tree and its decision two steps below
 * a width: the window's on the page (`md`), the tab's own in a tab of the
 * panel (`@3xl`, its content being the container).
 */
export function useLedgerSteps() {
  return useInTab()
    ? {
        tree: "w-full @3xl:w-72 @3xl:shrink-0 @3xl:border-r @5xl:w-80",
        narrowHidden: "@max-3xl:hidden",
        wideHidden: "@3xl:hidden",
        wideShown: "hidden flex-1 @3xl:block",
      }
    : {
        tree: "w-full md:w-72 md:shrink-0 md:border-r lg:w-80",
        narrowHidden: "max-md:hidden",
        wideHidden: "md:hidden",
        wideShown: "hidden flex-1 md:block",
      }
}
