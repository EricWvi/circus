import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Every test file locks under a temporary home, never the user's.
    setupFiles: ["test/setup-lock-home.ts"],
  },
});
