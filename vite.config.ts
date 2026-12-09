import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  // Tauri on macOS runs in WebKit (Safari 16+): no need to down-level modern JS.
  build: {
    target: "safari16",
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      output: {
        // Big libraries in their own long-lived chunks.
        manualChunks: (id: string) =>
          id.includes("node_modules/three/") ? "three" : id.includes("node_modules/@xterm/") ? "xterm" : undefined,
      },
    },
  },
}));
