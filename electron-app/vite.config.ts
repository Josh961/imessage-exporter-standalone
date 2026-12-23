import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { defineConfig } from "vitest/config";

// Date bugs hide when the tests run in UTC, as they do in CI. Set before Vitest
// starts its workers, which inherit it.
if (process.env.VITEST) process.env.TZ = "America/New_York";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src/renderer"),
    },
  },
  root: ".",
  base: "./",
  server: {
    port: 5173,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    setupFiles: "./src/renderer/test/setup.ts",
  },
});
