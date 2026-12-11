import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// Mesh needs Buffer/crypto in the browser: the polyfills plugin provides them.
// The dev server proxies two backends so the page talks to one origin:
//   /guardian → the guardian service (guardian/, port 8787)
//   /koios    → Koios preprod (a free public indexer; used when no Demeter key
//               is configured). Mesh sends an empty Authorization header that
//               Koios rejects, so the proxy drops it.
export default defineConfig({
  plugins: [react(), nodePolyfills()],
  // dos-llaves-off-chain is linked from ../off-chain, which has its own
  // node_modules. Resolve the shared libraries from here so there is a single
  // copy of Mesh in the bundle and the polyfills apply to it.
  resolve: { dedupe: ["@meshsdk/core", "@contracts-library/meshjs"] },
  build: { target: "esnext" },
  optimizeDeps: { esbuildOptions: { target: "esnext" } },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/guardian": {
        target: "http://127.0.0.1:8787",
        rewrite: (p) => p.replace(/^\/guardian/, ""),
      },
      "/koios": {
        target: "https://preprod.koios.rest",
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/koios/, ""),
        configure: (proxy) => {
          proxy.on("proxyReq", (req) => {
            req.removeHeader("authorization");
            req.removeHeader("cookie");
          });
        },
      },
    },
  },
});
