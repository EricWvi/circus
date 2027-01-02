import { Trans, useTranslation } from "react-i18next"

import { CommandBlock } from "@/components/command-block"
import { Message } from "@/components/library/preview-parts"

import { safeDirectoryCommand } from "./changes-text"

/**
 * What the Changes and diff tabs show when Git refuses the repository (it
 * belongs to another user on the device): why, and the command that trusts
 * it, to select or copy. `path`: the session's working directory, which is
 * the repository's top folder unless the session starts below it (the
 * server doesn't say which for a refused repository), so a sentence after
 * the command says what to use then.
 */
export function UnsafeRepositoryMessage({ path }: { path: string }) {
  const { t } = useTranslation()
  return (
    <Message text={t("changes.unsafe")}>
      <CommandBlock command={safeDirectoryCommand(path)} wrap className="w-full max-w-xl rounded-md text-left text-xs" />
      <p>{t("changes.unsafeTopFolder")}</p>
    </Message>
  )
}

/** The same in a sentence, the command in it to select (the line under the new tab's cards). */
export function UnsafeRepositorySentence({ path }: { path: string }) {
  const { t } = useTranslation()
  return (
    <>
      <Trans
        i18nKey="tabPanel.blocked.unsafe"
        values={{ command: safeDirectoryCommand(path) }}
        components={{ command: <code className="font-mono text-xs [overflow-wrap:anywhere] text-foreground select-all" /> }}
      />
      {/* The next sentence: a space, but none after a full-width stop. */}
      {/[。！？]$/.test(t("tabPanel.blocked.unsafe", { command: "" })) ? "" : " "}
      {t("changes.unsafeTopFolder")}
    </>
  )
}
