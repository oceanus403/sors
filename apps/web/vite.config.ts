import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { fileURLToPath } from "node:url";
import { radixStyles } from "./radix-styles";

const discoveryEntry = fileURLToPath(new URL("./src/discovery-entry.ts", import.meta.url));
const frameHeaders = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

function rpcOrigins(endpoint: string, local = false) {
  const url = new URL(endpoint);
  if (url.username || url.password || (local
    ? !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || !["https:", "http:"].includes(url.protocol)
    : url.protocol !== "https:")) throw new Error("Invalid RPC origin for the content security policy.");
  const ws = new URL(url.origin);
  ws.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (url.port) ws.port = String(Number(url.port) + 1);
  return [url.origin, ws.origin];
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd());
  let discoveryBase = "./";
  const origins = command === "build" ? [
    ...rpcOrigins(env.VITE_DEVNET_RPC || "https://api.devnet.solana.com"),
    ...(env.VITE_TEST_LOCALNET === "1" ? rpcOrigins(env.VITE_LOCALNET_RPC || "http://127.0.0.1:8899", true) : []),
  ] : [];
  return {
  base: "./",
  server: { headers: frameHeaders },
  preview: { headers: frameHeaders },
  plugins: [
    nodePolyfills({ include: ["buffer", "crypto", "stream", "util", "process", "events"] }),
    radixStyles(),
    {
      name: "sors-early-discovery",
      apply: "build",
      configResolved(config) {
        discoveryBase = config.base;
      },
      buildStart() {
        this.emitFile({ type: "chunk", id: discoveryEntry, name: "discovery-entry" });
      },
      transformIndexHtml: {
        order: "post",
        handler(html, { bundle }) {
          const entry = Object.values(bundle ?? {}).find((item) => item.type === "chunk" && item.facadeModuleId === discoveryEntry);
          if (!entry) throw new Error("Missing market discovery entry.");
          return html.replace("<!-- discovery-entry -->",
            `<script type="module" async crossorigin src="${discoveryBase}${entry.fileName}"></script>`);
        },
      },
    },
    {
      name: "sors-content-security-policy",
      transformIndexHtml(html) {
        return command === "build" ? html.replace("__RPC_ORIGINS__", origins.join(" ")).replace("__RPC_ORIGIN__", origins[2] ?? origins[0])
          : html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*\/>(\r?\n)?|<link rel="preconnect" href="__RPC_ORIGIN__"[^>]*\/>(\r?\n)?/g, "");
      },
    },
  ],
  build: {
    outDir: process.env.SORS_BROWSER_BUILD_DIR,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom/client"],
        },
      },
    },
  },
  };
});
