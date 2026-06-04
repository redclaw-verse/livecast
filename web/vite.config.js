import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

// In dev, proxy the signaling endpoints to the local Node server on :8080 so
// the browser talks to same-origin /ws and /ice exactly as it will in prod.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  server: {
    host: true, // expose on the LAN so phones can reach the dev server
    proxy: {
      "/ice": "http://localhost:8080",
      "/health": "http://localhost:8080",
      "/ws": { target: "ws://localhost:8080", ws: true },
    },
  },
});
