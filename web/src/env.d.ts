interface ImportMetaEnv {
  /** "mock" or "server", a constant set by vite.config.ts; see `api/backend.ts`. */
  readonly VITE_CIRCUS_BACKEND: "mock" | "server"
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
