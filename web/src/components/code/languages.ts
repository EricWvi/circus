import type { Language, StreamParser } from "@codemirror/language"

/** One of CodeMirror's ports of its version 5 modes, renamed where our coloring needs it (languages/legacy.ts). */
const legacy =
  (id: string, mode: () => Promise<StreamParser<unknown>>) =>
  (): Promise<Language> =>
    Promise.all([import("./languages/legacy"), mode()]).then(([{ legacyLanguage }, parser]) => legacyLanguage(id, parser))

interface LanguageSpec {
  /** Other names for it, such as one written after a code fence. */
  aliases: string[]
  /** The extensions of its files, without the dot. */
  extensions?: string[]
  /** Names of its files without (or despite) an extension, lowercase. */
  fileNames?: string[]
  /** Loads it; null for plain text. */
  load: (() => Promise<Language>) | null
}

/**
 * The languages code can be colored in. Each loads on first use, in a chunk
 * of its own, so this module costs next to nothing: import CodeMirror here
 * only as types.
 */
const LANGUAGES = {
  text: { aliases: ["plain", "plaintext", "txt"], extensions: ["txt", "text"], load: null },
  typescript: {
    aliases: ["ts", "mts", "cts"],
    extensions: ["ts", "mts", "cts"],
    load: () => import("./languages/javascript").then((m) => m.typescriptLanguage),
  },
  tsx: { aliases: [], extensions: ["tsx"], load: () => import("./languages/javascript").then((m) => m.tsxLanguage) },
  javascript: {
    aliases: ["js", "mjs", "cjs", "node"],
    extensions: ["js", "mjs", "cjs"],
    load: () => import("./languages/javascript").then((m) => m.javascriptLanguage),
  },
  jsx: { aliases: [], extensions: ["jsx"], load: () => import("./languages/javascript").then((m) => m.jsxLanguage) },
  python: {
    aliases: ["py", "python3", "py3"],
    extensions: ["py", "pyi", "pyw"],
    load: () => import("./languages/python").then((m) => m.pythonLanguage),
  },
  go: {
    aliases: ["golang"],
    extensions: ["go"],
    // Not Go, but close enough to color.
    fileNames: ["go.mod", "go.work"],
    load: () => import("./languages/go").then((m) => m.goLanguage),
  },
  rust: { aliases: ["rs"], extensions: ["rs"], load: () => import("./languages/rust").then((m) => m.rustLanguage) },
  java: { aliases: [], extensions: ["java"], load: () => import("./languages/java").then((m) => m.javaLanguage) },
  // C and C++ share a parser.
  cpp: {
    aliases: ["c", "c++", "cc", "cxx", "h", "hpp", "cuda", "arduino"],
    extensions: ["c", "h", "cc", "cpp", "cxx", "c++", "hh", "hpp", "hxx", "h++", "cu", "ino"],
    load: () => import("./languages/cpp").then((m) => m.cppLanguage),
  },
  json: {
    aliases: ["jsonc", "json5"],
    extensions: ["json", "jsonc", "json5"],
    load: () => import("./languages/json").then((m) => m.jsonLanguage),
  },
  yaml: { aliases: ["yml"], extensions: ["yaml", "yml"], load: () => import("./languages/yaml").then((m) => m.yamlLanguage) },
  toml: {
    aliases: [],
    extensions: ["toml"],
    load: legacy("toml", () => import("@codemirror/legacy-modes/mode/toml").then((m) => m.toml)),
  },
  ini: {
    aliases: ["properties", "dosini", "cfg", "conf", "dotenv", "env", "editorconfig", "gitconfig"],
    extensions: ["ini", "cfg", "conf", "properties", "env"],
    fileNames: [".env", ".editorconfig", ".gitconfig", ".npmrc"],
    load: legacy("ini", () => import("@codemirror/legacy-modes/mode/properties").then((m) => m.properties)),
  },
  html: {
    aliases: ["htm", "xhtml"],
    extensions: ["html", "htm", "xhtml"],
    load: () => import("./languages/html").then((m) => m.htmlLanguage),
  },
  css: { aliases: [], extensions: ["css"], load: () => import("./languages/css").then((m) => m.cssLanguage) },
  scss: { aliases: [], extensions: ["scss"], load: () => import("./languages/sass").then((m) => m.scssLanguage) },
  sass: { aliases: [], extensions: ["sass"], load: () => import("./languages/sass").then((m) => m.indentedSassLanguage) },
  less: { aliases: [], extensions: ["less"], load: () => import("./languages/less").then((m) => m.lessLanguage) },
  sql: { aliases: [], extensions: ["sql"], load: () => import("./languages/sql").then((m) => m.sqlLanguage) },
  postgresql: {
    aliases: ["postgres", "pgsql", "plpgsql"],
    extensions: ["pgsql"],
    load: () => import("./languages/sql").then((m) => m.postgresqlLanguage),
  },
  mysql: { aliases: ["mariadb"], load: () => import("./languages/sql").then((m) => m.mysqlLanguage) },
  sqlite: { aliases: ["sqlite3"], load: () => import("./languages/sql").then((m) => m.sqliteLanguage) },
  markdown: {
    aliases: ["md", "gfm"],
    extensions: ["md", "markdown", "mdown", "mkd"],
    load: () => import("./languages/markdown").then((m) => m.markdownLanguage),
  },
  xml: {
    aliases: ["svg", "xsd", "xsl", "xslt", "plist"],
    extensions: ["xml", "svg", "xsd", "xsl", "xslt", "plist", "rss", "atom", "csproj", "fsproj", "vbproj"],
    load: () => import("./languages/xml").then((m) => m.xmlLanguage),
  },
  php: { aliases: [], extensions: ["php", "phtml"], load: () => import("./languages/php").then((m) => m.phpLanguage) },
  shell: {
    // A terminal's session too: its commands are colored, its output as it comes.
    aliases: ["bash", "sh", "shellscript", "zsh", "ksh", "console", "shell-session", "sh-session", "shellsession", "terminal"],
    extensions: ["sh", "bash", "zsh", "ksh"],
    fileNames: [".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".envrc"],
    load: legacy("shell", () => import("@codemirror/legacy-modes/mode/shell").then((m) => m.shell)),
  },
  diff: {
    aliases: ["patch", "udiff"],
    extensions: ["diff", "patch"],
    load: legacy("diff", () => import("@codemirror/legacy-modes/mode/diff").then((m) => m.diff)),
  },
  dockerfile: {
    aliases: ["docker", "containerfile"],
    extensions: ["dockerfile", "containerfile"],
    fileNames: ["dockerfile", "containerfile"],
    load: legacy("dockerfile", () => import("@codemirror/legacy-modes/mode/dockerfile").then((m) => m.dockerFile)),
  },
  ruby: {
    aliases: ["rb"],
    extensions: ["rb", "rake", "gemspec", "ru"],
    fileNames: ["gemfile", "rakefile", "podfile", "vagrantfile", "brewfile"],
    load: legacy("ruby", () => import("@codemirror/legacy-modes/mode/ruby").then((m) => m.ruby)),
  },
  swift: {
    aliases: [],
    extensions: ["swift"],
    load: legacy("swift", () => import("@codemirror/legacy-modes/mode/swift").then((m) => m.swift)),
  },
  kotlin: {
    aliases: ["kt", "kts"],
    extensions: ["kt", "kts"],
    load: legacy("kotlin", () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.kotlin)),
  },
  csharp: {
    aliases: ["cs", "c#"],
    extensions: ["cs", "csx"],
    load: legacy("csharp", () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.csharp)),
  },
  scala: {
    aliases: [],
    extensions: ["scala", "sc"],
    load: legacy("scala", () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.scala)),
  },
  dart: {
    aliases: [],
    extensions: ["dart"],
    load: legacy("dart", () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.dart)),
  },
  objectivec: {
    aliases: ["objc", "objective-c", "obj-c"],
    extensions: ["m", "mm"],
    load: legacy("objectivec", () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.objectiveC)),
  },
  protobuf: {
    aliases: ["proto", "proto3"],
    extensions: ["proto"],
    load: legacy("protobuf", () => import("@codemirror/legacy-modes/mode/protobuf").then((m) => m.protobuf)),
  },
  lua: { aliases: [], extensions: ["lua"], load: legacy("lua", () => import("@codemirror/legacy-modes/mode/lua").then((m) => m.lua)) },
  perl: {
    aliases: ["pl"],
    extensions: ["pl", "pm"],
    load: legacy("perl", () => import("@codemirror/legacy-modes/mode/perl").then((m) => m.perl)),
  },
  r: { aliases: [], extensions: ["r"], load: legacy("r", () => import("@codemirror/legacy-modes/mode/r").then((m) => m.r)) },
  powershell: {
    aliases: ["ps1", "pwsh", "posh"],
    extensions: ["ps1", "psm1", "psd1"],
    load: legacy("powershell", () => import("@codemirror/legacy-modes/mode/powershell").then((m) => m.powerShell)),
  },
  nginx: {
    aliases: ["nginxconf"],
    fileNames: ["nginx.conf"],
    load: legacy("nginx", () => import("@codemirror/legacy-modes/mode/nginx").then((m) => m.nginx)),
  },
  cmake: {
    aliases: [],
    extensions: ["cmake"],
    fileNames: ["cmakelists.txt"],
    load: legacy("cmake", () => import("@codemirror/legacy-modes/mode/cmake").then((m) => m.cmake)),
  },
  haskell: {
    aliases: ["hs"],
    extensions: ["hs"],
    load: legacy("haskell", () => import("@codemirror/legacy-modes/mode/haskell").then((m) => m.haskell)),
  },
  groovy: {
    aliases: ["gradle"],
    extensions: ["groovy", "gradle"],
    fileNames: ["jenkinsfile"],
    load: legacy("groovy", () => import("@codemirror/legacy-modes/mode/groovy").then((m) => m.groovy)),
  },
  julia: {
    aliases: ["jl"],
    extensions: ["jl"],
    load: legacy("julia", () => import("@codemirror/legacy-modes/mode/julia").then((m) => m.julia)),
  },
  latex: {
    aliases: ["tex"],
    extensions: ["tex", "sty"],
    load: legacy("latex", () => import("@codemirror/legacy-modes/mode/stex").then((m) => m.stex)),
  },
} satisfies Record<string, LanguageSpec>

export type CodeLanguage = keyof typeof LANGUAGES

const ids = Object.keys(LANGUAGES) as CodeLanguage[]
const spec = (id: CodeLanguage): LanguageSpec => LANGUAGES[id]

const byName = new Map<string, CodeLanguage>(ids.flatMap((id) => [id, ...spec(id).aliases].map((name) => [name, id] as const)))
const byExtension = new Map<string, CodeLanguage>(ids.flatMap((id) => (spec(id).extensions ?? []).map((ext) => [ext, id] as const)))
const byFileName = new Map<string, CodeLanguage>(ids.flatMap((id) => (spec(id).fileNames ?? []).map((name) => [name, id] as const)))

/**
 * The language a name (a code fence's, say) stands for: its own or one of
 * its aliases, whatever the case. Exact names only, since CodeMirror's fuzzy
 * matching takes `plaintext` for LaTeX. Plain text for any other name.
 */
export const codeLanguage = (name: string): CodeLanguage => byName.get(name.trim().toLowerCase()) ?? "text"

/**
 * The language of a file, by its path or name: a whole name it is known by
 * (`Dockerfile`, `go.mod`), else its extension. Plain text for any other.
 */
export function fileLanguage(path: string): CodeLanguage {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase()
  const whole = byFileName.get(name)
  if (whole) return whole
  const dot = name.lastIndexOf(".")
  return (dot > 0 && byExtension.get(name.slice(dot + 1))) || "text"
}

/** Every language, with its aliases, extensions and file names: for the docs and tests. */
export const codeLanguages = (): { id: CodeLanguage; aliases: string[]; extensions: string[]; fileNames: string[] }[] =>
  ids.map((id) => ({ id, aliases: spec(id).aliases, extensions: spec(id).extensions ?? [], fileNames: spec(id).fileNames ?? [] }))

const loading = new Map<CodeLanguage, Promise<Language | null>>()
const loaded = new Map<CodeLanguage, Language>()

/** Loads a language, once; null for plain text and for one that can't be loaded, which the next use tries again. */
export function loadLanguage(id: CodeLanguage): Promise<Language | null> {
  const { load } = spec(id)
  if (load === null) return Promise.resolve(null)
  let language = loading.get(id)
  if (!language) {
    language = load().then(
      (done) => {
        loaded.set(id, done)
        return done
      },
      (error: unknown) => {
        console.error(`Failed to load the ${id} language:`, error)
        loading.delete(id)
        return null
      },
    )
    loading.set(id, language)
  }
  return language
}

/** A language already loaded, at once; null for plain text and one not loaded yet. */
export const loadedLanguage = (id: CodeLanguage): Language | null => loaded.get(id) ?? null
