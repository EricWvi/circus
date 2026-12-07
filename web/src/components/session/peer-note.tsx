import { MessagesSquareIcon } from "lucide-react"
import { Trans, useTranslation } from "react-i18next"

import { MessageResponse, type MessageResponseProps } from "@/components/ai-elements/message"
import { textHtmlRehypePlugins } from "@/lib/message-markdown"
import { parsePeerNotification } from "@/lib/peer-sessions"

import { SessionName } from "./agent-note"

const messageClass = "max-h-[28rem] overflow-y-auto border-l-2 pl-3 break-words"

const textHtml = textHtmlRehypePlugins as unknown as NonNullable<MessageResponseProps["rehypePlugins"]>

/**
 * Markdown another session wrote (a peer message, a team result), rendered
 * like a message but with raw HTML as text.
 */
export function PeerMarkdown({ children }: { children: string }) {
  return <MessageResponse rehypePlugins={textHtml}>{children}</MessageResponse>
}

/**
 * A peer_message note: another main session of the project sent this one a
 * message. A compact card naming the sender (linked to its page) and the
 * user it talks with, then the message as Markdown. Text that isn't the
 * note's shape shows as it is, under the same heading.
 */
export function PeerMessageCard({ text }: { text: string }) {
  const { t } = useTranslation()
  const note = parsePeerNotification(text)
  return (
    <div className="flex flex-col gap-2 border px-3 py-2 text-sm" data-peer-note={note ? "parsed" : "raw"}>
      <p className="flex min-w-0 items-start gap-2">
        <MessagesSquareIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
          {note ? (
            <Trans
              i18nKey={note.user ? "session.peerNote.from" : "session.peerNote.fromNoUser"}
              values={{ name: note.name, user: note.user }}
              components={{ name: <PeerName name={note.name} /> }}
            />
          ) : (
            t("session.peerNote.fromUnknown")
          )}
        </span>
      </p>
      {note ? (
        <div className={messageClass} data-peer-note-message>
          <PeerMarkdown>{note.message}</PeerMarkdown>
        </div>
      ) : (
        <p className={`${messageClass} font-mono text-xs whitespace-pre-wrap`} data-peer-note-message>
          {text}
        </p>
      )}
    </div>
  )
}

/** The sender's name inside the heading: Trans passes the name as its children. */
function PeerName({ name }: { name: string; children?: unknown }) {
  return <SessionName name={name} className="text-foreground" />
}
