/**
 * Node side of the M1 browser check (frontend /dev/crypto-check), Web Crypto + @hpke/core as in the backend.
 *   encrypt <publicKey base64url>               -> a career file object (base64url) for that public key
 *   decrypt <backup file> <object base64url>    -> restores the browser's key backup (password from
 *                                                  CAREER_BACKUP_PASSWORD) and decrypts the object
 */
import { readFile } from "node:fs/promises";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { decryptFile, encryptFile, fromBase64Url, importPublicKey, restoreKeyBackup, sha256Hex, toBase64Url } from "../../shared/career/container.ts";

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const [mode, a, b] = process.argv.slice(2);

if (mode === "encrypt" && a) {
  const text = JSON.stringify({ check: "Node(Backend)에서 암호화한 경력 파일 샘플", at: new Date().toISOString() });
  const object = await encryptFile(suite, await importPublicKey(fromBase64Url(a)), new TextEncoder().encode(text));
  console.error(`plaintext SHA-256 ${await sha256Hex(new TextEncoder().encode(text))}`);
  console.log(toBase64Url(object));
} else if (mode === "decrypt" && a && b) {
  const password = process.env.CAREER_BACKUP_PASSWORD;
  if (!password) throw new Error("set CAREER_BACKUP_PASSWORD");
  const pair = await restoreKeyBackup(await readFile(a, "utf8"), password);
  const plain = await decryptFile(suite, pair, fromBase64Url(b));
  console.log(`PASS decrypted in Node: ${new TextDecoder().decode(plain)}`);
} else {
  console.error("usage: career-crypto-check encrypt <publicKey> | decrypt <backupFile> <object>");
  process.exitCode = 2;
}
