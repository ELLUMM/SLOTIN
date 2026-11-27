import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

/**
 * Trust settings of the My Career Wallet page, fixed at build time (DECISIONS.md §15.8): the official
 * CareerSBT (chain id, address, runtime code hash) from the career deployment record and the IPFS gateways.
 * The page reads only the chain (through MetaMask) and these gateways: no SlotIn backend, database or
 * Pinata key. VITE_CAREER_RECORD overrides the record path; gateways: see backendGateways() below.
 */
function careerTrust(env: Record<string, string>) {
  const file = path.resolve(__dirname, env.VITE_CAREER_RECORD ?? "../contracts/deployments/localhost.career.json");
  if (!existsSync(file)) return null;
  const r = JSON.parse(readFileSync(file, "utf8")) as { chainId: number; address: string; runtimeCodeHash: string };
  return { chainId: r.chainId, address: r.address, runtimeCodeHash: r.runtimeCodeHash };
}

/**
 * Default gateways = the backend's IPFS settings, so the wallet page uses the same gateways as the backend
 * (dedicated Pinata gateway first, then the public ones). Only these two non-secret keys are read from
 * backend/.env; nothing else of that file (e.g. PINATA_JWT) is read into the build.
 */
function backendGateways(): string[] | null {
  const file = path.resolve(__dirname, "../backend/.env");
  if (!existsSync(file)) return null;
  const vals: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^(IPFS_GATEWAY_URL|IPFS_PUBLIC_GATEWAYS)=(.*)$/.exec(line.trim());
    if (m) vals[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  const origins = [vals.IPFS_GATEWAY_URL, ...(vals.IPFS_PUBLIC_GATEWAYS ?? "").split(",")].map((g) => (g ?? "").trim().replace(/\/+$/, "")).filter((g) => /^https:\/\/[^/]+$/.test(g));
  return origins.length > 0 ? origins.map((g) => `${g}/ipfs/`) : null;
}

// Dev server on the backend's APP_ORIGIN (http://localhost:5173, used in the wallet-link message);
// /api/* is proxied to the backend so the browser talks to one origin.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "VITE_");
  // VITE_IPFS_GATEWAYS (URL prefixes ending in /ipfs/) > backend/.env IPFS settings > public defaults
  const gateways = env.VITE_IPFS_GATEWAYS
    ? env.VITE_IPFS_GATEWAYS.split(",").map((g) => g.trim()).filter(Boolean)
    : (backendGateways() ?? ["https://ipfs.io/ipfs/", "https://dweb.link/ipfs/"]);
  return {
    plugins: [react()],
    define: {
      __CAREER_TRUST__: JSON.stringify(careerTrust(env)),
      __IPFS_GATEWAYS__: JSON.stringify(gateways),
      // public JSON-RPC of the chain for verify.html (no MetaMask needed by the verifier)
      __PUBLIC_RPC__: JSON.stringify(env.VITE_PUBLIC_RPC ?? "http://127.0.0.1:8545"),
      // where request links point (the worker's SlotIn page); default: same origin + /share
      __SHARE_URL__: JSON.stringify(env.VITE_SHARE_URL ?? null),
    },
    // two pages: the SlotIn app and the standalone verifier page (dist/verify.html, static hosting)
    build: { rollupOptions: { input: { main: path.resolve(__dirname, "index.html"), verify: path.resolve(__dirname, "verify.html") } } },
    server: {
      port: 5173,
      strictPort: true,
      fs: { allow: [".."] }, // shared/ modules
      proxy: {
        "/api": { target: "http://localhost:4000", changeOrigin: false, rewrite: (p) => p.replace(/^\/api/, "") },
      },
    },
  };
});
