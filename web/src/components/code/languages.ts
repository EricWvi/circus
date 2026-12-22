import type { Language } from "@codemirror/language"

/**
 * The languages code can be colored in. Each loads on first use, in a chunk
 * of its own, so this module costs next to nothing: import CodeMirror here
 * only as types.
 */
const LANGUAGES = {
  text: { aliases: ["plain", "plaintext", "txt"], load: null },
  shell: {
    aliases: ["bash", "sh", "shellscript", "zsh"],
    load: () => import("./languages/shell").then((m) => m.shellLanguage),
  },
} satisfies Record<string, { aliases: string[]; load: (() => Promise<Language>) | null }>

export type CodeLanguage = keyof typeof LANGUAGES

const byName = new Map<string, CodeLanguage>(
  (Object.keys(LANGUAGES) as CodeLanguage[]).flatMap((id) => [id, ...LANGUAGES[id].aliases].map((name) => [name, id] as const)),
)

/**
 * The language a name (a code fence's, say) stands for: its own or one of
 * its aliases, whatever the case. Exact names only, since CodeMirror's fuzzy
 * matching takes `plaintext` for LaTeX. Plain text for any other name.
 */
export const codeLanguage = (name: string): CodeLanguage => byName.get(name.toLowerCase()) ?? "text"

const loading = new Map<CodeLanguage, Promise<Language | null>>()

/** Loads a language, once; null for plain text and for one that can't be loaded, which the next use tries again. */
export function loadLanguage(id: CodeLanguage): Promise<Language | null> {
  const { load } = LANGUAGES[id]
  if (load === null) return Promise.resolve(null)
  let language = loading.get(id)
  if (!language) {
    language = load().catch((error: unknown) => {
      console.error(`Failed to load the ${id} language:`, error)
      loading.delete(id)
      return null
    })
    loading.set(id, language)
  }
  return language
}
