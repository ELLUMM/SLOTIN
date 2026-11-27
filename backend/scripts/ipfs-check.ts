/**
 * Real Pinata check (run once a key is configured: IPFS_STORE=pinata, PINATA_JWT, IPFS_GATEWAY_URL in .env).
 * Uploads two encrypted test objects with random content (no personal data; a small one that fits one raw
 * block and a ~600 KB one that Pinata chunks), then, WITHOUT the JWT and without SlotIn, reads each back
 * through the dedicated gateway and every IPFS_PUBLIC_GATEWAYS entry, compares the bytes and decrypts them
 * with the throwaway key. Unpins both at the end (KEEP=1 keeps them).
 *
 * Usage: npm run ipfs:check
 */
import { randomBytes } from "node:crypto";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { decryptFile, encryptFile, generateWorkerKeyPair, lockKeyPair } from "../../shared/career/container.ts";
import { loadEnv } from "../src/config/env.ts";
import { cidV1Raw, PinataCidStore } from "../src/storage/ipfs.ts";

const env = loadEnv();
if (env.career.ipfsStore !== "pinata") {
  console.error("set IPFS_STORE=pinata, PINATA_JWT and IPFS_GATEWAY_URL in backend/.env first");
  process.exit(2);
}
const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const keys = await lockKeyPair(await generateWorkerKeyPair());
const store = new PinataCidStore({ jwt: env.career.pinataJwt!, gateway: env.career.gatewayUrl! });
const gateways = [env.career.gatewayUrl!.replace(/\/+$/, ""), ...env.career.publicGateways];
let failed = 0;
const cids: string[] = [];

async function readVia(gateway: string, cid: string): Promise<Uint8Array | null> {
  for (let i = 0; i < 12; i++) {
    try {
      const res = await fetch(`${gateway}/ipfs/${cid}`, { signal: AbortSignal.timeout(30_000) }); // no Authorization header
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      console.log(`    ${gateway}: HTTP ${res.status}, retrying`);
    } catch (e) {
      console.log(`    ${gateway}: ${(e as Error).message}, retrying`);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return null;
}

try {
  for (const [label, size] of [["small (one raw block)", 2048], ["chunked (~600 KB)", 600 * 1024]] as const) {
    const plain = new Uint8Array(randomBytes(size));
    const object = await encryptFile(suite, keys.publicKey, plain);
    const cid = await store.put(object);
    cids.push(cid);
    console.log(`${label}: uploaded ${object.length} bytes -> ${cid} (${cid === cidV1Raw(object) ? "raw-block CID, self-verifying" : "UnixFS CID, verified by read-back"})`);
    for (const g of gateways) {
      const back = await readVia(g, cid);
      const ok = back !== null && Buffer.from(back).equals(Buffer.from(object)) && Buffer.from(await decryptFile(suite, keys, back)).equals(Buffer.from(plain));
      if (!ok) failed++;
      console.log(`  ${ok ? "PASS" : "FAIL"}  ${g}/ipfs/${cid}${ok ? " (same bytes, decrypted)" : ""}`);
    }
  }
} finally {
  if (process.env.KEEP !== "1") {
    for (const cid of cids) await store.unpin(cid).then(() => console.log(`unpinned ${cid}`), (e) => console.log(`unpin ${cid} failed: ${(e as Error).message}`));
  }
}
console.log(failed === 0 ? "All gateway reads passed." : `${failed} gateway read(s) failed (public gateways can be slow to find new content; rerun with KEEP=1 to retry later).`);
process.exitCode = failed === 0 ? 0 : 1;
