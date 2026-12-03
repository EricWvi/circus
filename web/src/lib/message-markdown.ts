// How messages render Markdown, beyond Streamdown's defaults: links to the
// Library (`circus://library/...`) survive sanitizing so they can show as
// chips; every other circus link shows as its text (see
// `components/library/message-link.tsx`).

import { defaultRehypePlugins } from "streamdown"

const [sanitizePlugin, streamdownSchema] = defaultRehypePlugins.sanitize as [
  unknown,
  { protocols?: Record<string, string[]> } & Record<string, unknown>,
]

/** Streamdown's sanitizing schema, with `circus:` links kept. */
export const messageSanitizeSchema = {
  ...streamdownSchema,
  protocols: { ...streamdownSchema.protocols, href: [...(streamdownSchema.protocols?.href ?? []), "circus"] },
}

/** Streamdown's rehype plugins (raw HTML, sanitizing, hardening), sanitizing with `messageSanitizeSchema`. */
export const messageRehypePlugins = [
  defaultRehypePlugins.raw,
  [sanitizePlugin, messageSanitizeSchema],
  defaultRehypePlugins.harden,
] as const
