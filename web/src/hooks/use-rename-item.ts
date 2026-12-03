import { useRenameLibraryItem } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { useShowNotice } from "@/components/notice-context"
import { i18n } from "@/i18n/i18n"
import { failureText } from "@/lib/library-text"

/** Renames an item; a refusal shows as a notice (the input closes either way). */
export function useRenameItem() {
  const rename = useRenameLibraryItem()
  const showNotice = useShowNotice()
  return (item: LibraryItem, name: string) =>
    rename.mutateAsync({ itemId: item.itemId, name }).catch((error: unknown) => {
      showNotice({
        content: () => ({
          title: i18n.t("library.items.renameFailed", { name: item.name }),
          lines: [{ text: failureText(error) }],
        }),
        failure: true,
      })
    })
}
