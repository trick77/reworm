import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Relative: one bundle runs under any PUBLIC_PATH. The chunks load relative to each other; the server rewrites
  // the shell's "./" refs to its base path (backend/web/embed.go), since the shell is served on deep routes too.
  base: "./",
  server: { proxy: { "/api": "http://127.0.0.1:8080" } },
  build: {
    outDir: "../backend/web/dist",
    // ship empties the dir but for its .gitkeep before the build; vite's own
    // emptying would take the .gitkeep with it.
    emptyOutDir: false,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    // Hang guards; above setup.ts's asyncUtilTimeout, so a stuck wait reports what it waited for.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      // lcov is what ship check reads (the UI floor and the patch gate);
      // text-summary is for humans.
      reporter: ["text-summary", "lcov"],
      reportsDirectory: "../coverage/ui",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/**/*.d.ts",
        "src/main.tsx",
        "src/test/**",
      ],
    },
  },
});
