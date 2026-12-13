import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["capture/probe.ts"], testTimeout: 300_000 },
});
