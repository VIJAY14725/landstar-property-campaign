import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    outDir: "site",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: "index.html",
        campaignBuilder: "campaign-builder.html",
        preferences: "preferences.html"
      }
    }
  }
});
