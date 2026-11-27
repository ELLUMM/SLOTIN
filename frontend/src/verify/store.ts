/** The verifier page's own requests (temporary key pairs) in this browser's IndexedDB, keyed by nonce. */
import type { KeyPair } from "../../../shared/career/container.ts";
import type { PresentationRequest } from "../../../shared/career/presentation.ts";

export interface StoredRequest {
  request: PresentationRequest;
  recipient: KeyPair;
  createdAt: number;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("slotin-verifier", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("requests");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const r = fn(db.transaction("requests", mode).objectStore("requests"));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } finally {
    db.close();
  }
}
export const saveRequest = (r: StoredRequest) => run("readwrite", (s) => s.put(r, r.request.nonce));
export const listRequests = () => run<StoredRequest[]>("readonly", (s) => s.getAll() as IDBRequest<StoredRequest[]>);
export const deleteRequest = (nonce: string) => run("readwrite", (s) => s.delete(nonce));
