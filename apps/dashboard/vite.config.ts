import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.MIKXX_API_URL ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/v1": api, "/healthz": api, "/readyz": api } },
  preview: { port: 4173, proxy: { "/v1": api, "/healthz": api, "/readyz": api } },
  build: { outDir: "dist", sourcemap: false },
});
