/** Build-time trust settings (vite.config.ts). */
declare const __CAREER_TRUST__: { chainId: number; address: string; runtimeCodeHash: string } | null;
declare const __IPFS_GATEWAYS__: string[];
declare const __PUBLIC_RPC__: string;
declare const __SHARE_URL__: string | null;

/** Static images bundled by Vite (URL string). */
declare module "*.png" {
  const src: string;
  export default src;
}
