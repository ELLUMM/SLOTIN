/** HPKE suite and the worker's key store (IndexedDB) for career files (DECISIONS.md §15.5). */
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import type { KeyPair } from "../../../shared/career/container.ts";

export const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });

const DB_NAME = "slotin-career-keys";
const STORE = "keys";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** Stores the key pair (the private key must already be non-extractable) under a per-account key. */
export const saveKeyPair = (accountKey: string, pair: KeyPair) => run("readwrite", (s) => s.put(pair, accountKey));
export const loadKeyPair = (accountKey: string) => run<KeyPair | undefined>("readonly", (s) => s.get(accountKey));
export const deleteKeyPair = (accountKey: string) => run("readwrite", (s) => s.delete(accountKey));

/** IndexedDB key of a worker's key pair: per wallet, so My Career Wallet finds it without signing in. */
export const walletKeyId = (wallet: string) => `wallet:${wallet.toLowerCase()}`;
