import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss()],
  // In dev, route Anthropic calls through Vite's proxy (browsers block the
  // direct URL via CORS unless the dangerous-direct-browser-access header is
  // honoured). In production builds the app calls api.anthropic.com directly.
  define: { __USE_PROXY__: command === "serve" },
  server: {
    historyApiFallback: true,
    proxy: {
      "/api/anthropic": {
        target: "https://api.anthropic.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/anthropic/, ""),
      },
      "/api/openai": {
        target: "https://api.openai.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/openai/, ""),
      },
    },
  },
}));
