// How messages render Markdown, beyond Streamdown's defaults: links to
// attachments and the Library (`circus://attachment/...`,
// `circus://library/...`) survive sanitizing so they can show as chips; every other circus link shows as its text (see
// `components/library/message-link.tsx`); "#12" refers to an issue of the
// session's project.

import { defaultRehypePlugins } from "streamdown"

import { rehypeIssueRefs } from "./ledger-markdown"

const [sanitizePlugin, streamdownSchema] = defaultRehypePlugins.sanitize as [
  unknown,
  { protocols?: Record<string, string[]> } & Record<string, unknown>,
]

/** Streamdown's sanitizing schema, with `circus:` links kept. */
export const messageSanitizeSchema = {
  ...streamdownSchema,
  protocols: { ...streamdownSchema.protocols, href: [...(streamdownSchema.protocols?.href ?? []), "circus"] },
}

/**
 * Streamdown's rehype plugins (raw HTML, sanitizing, hardening),
 * sanitizing with `messageSanitizeSchema`, then issue references ("#12").
 */
export const messageRehypePlugins = [
  defaultRehypePlugins.raw,
  [sanitizePlugin, messageSanitizeSchema],
  defaultRehypePlugins.harden,
  rehypeIssueRefs,
] as const

/**
 * The same without rehype-raw, so raw HTML shows as text: for what one
 * session wrote to another (`<config>`, `Promise<void>` stay as written).
 */
export const textHtmlRehypePlugins = [
  [sanitizePlugin, messageSanitizeSchema],
  defaultRehypePlugins.harden,
  rehypeIssueRefs,
] as const
