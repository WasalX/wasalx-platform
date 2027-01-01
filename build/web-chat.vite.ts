import { resolve } from "node:path";
import { defineConfig } from "vite";

// A separate build so the portal never serves the frame or its launcher.
export default defineConfig({
  base: "/web-chat/",
  publicDir: false,
  resolve: { alias: { "/fonts": resolve("public/fonts") } },
  build: {
    outDir: "dist/web-chat",
    rolldownOptions: {
      input: {
        launcher: "app/web-chat/embed/launcher.ts",
        frame: "app/web-chat/embed/frame.tsx",
      },
      preserveEntrySignatures: "strict",
      output: {
        entryFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
