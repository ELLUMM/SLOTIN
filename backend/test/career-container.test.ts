import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import {
  ContainerError,
  createKeyBackup,
  decryptFile,
  decryptWithFileKey,
  encryptFile,
  exportPublicKey,
  FILE_INFO,
  fromBase64Url,
  generateWorkerKeyPair,
  HEADER_LENGTH,
  importPublicKey,
  lockKeyPair,
  openBytes,
  openFileKey,
  parseObject,
  pdfDecryptionProof,
  restoreKeyBackup,
  sealBytes,
  SHARE_INFO,
  sha256Hex,
  toBase64Url,
} from "../../shared/career/container.ts";

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const bytes = (s: string) => new TextEncoder().encode(s);

describe("shared/career container: encrypted file objects (Web Crypto + HPKE P-256)", () => {
  it("round trip with a locked (non-extractable) private key; layout and sizes are fixed", async () => {
    const pair = await lockKeyPair(await generateWorkerKeyPair());
    assert.equal(pair.privateKey.extractable, false);
    const plain = bytes('{"schema":"slotin-career-credential"}');
    const object = await encryptFile(suite, pair.publicKey, plain);
    assert.equal(object.length, HEADER_LENGTH + 12 + plain.length + 16);
    assert.deepEqual(object.subarray(0, 4), bytes("SLC1"));
    assert.deepEqual(await decryptFile(suite, pair, object), plain);
    // the header holds no plaintext: the content never appears in the object
    assert.equal(Buffer.from(object).indexOf(Buffer.from("slotin")), -1);
  });

  it("the public key only (from its raw 65 bytes) is enough to encrypt; a fresh key per file", async () => {
    const pair = await generateWorkerKeyPair();
    const raw = await exportPublicKey(pair.publicKey);
    assert.equal(raw.length, 65);
    const pub = await importPublicKey(raw);
    const a = await encryptFile(suite, pub, bytes("same"));
    const b = await encryptFile(suite, pub, bytes("same"));
    assert.notDeepEqual(a, b);
    assert.notDeepEqual(await openFileKey(suite, pair, a), await openFileKey(suite, pair, b));
    assert.deepEqual(await decryptFile(suite, pair, a), bytes("same"));
  });

  it("another key, a modified header, ciphertext or magic is refused", async () => {
    const pair = await generateWorkerKeyPair();
    const other = await generateWorkerKeyPair();
    const object = await encryptFile(suite, pair.publicKey, bytes("secret career"));
    await assert.rejects(decryptFile(suite, other, object), ContainerError);
    for (const pos of [10, HEADER_LENGTH - 1, HEADER_LENGTH + 3, object.length - 1]) {
      const bad = object.slice();
      bad[pos] ^= 1;
      await assert.rejects(decryptFile(suite, pair, bad), ContainerError, `byte ${pos}`);
    }
    const magic = object.slice();
    magic[0] = 0x58;
    assert.throws(() => parseObject(magic), /magic/);
    assert.throws(() => parseObject(object.subarray(0, 100)), /too short/);
    // header of another object with this ciphertext: AES-GCM aad binds the header
    const second = await encryptFile(suite, pair.publicKey, bytes("secret career"));
    const swapped = new Uint8Array([...second.subarray(0, HEADER_LENGTH), ...object.subarray(HEADER_LENGTH)]);
    await assert.rejects(decryptFile(suite, pair, swapped), ContainerError);
  });

  it("share grant: the worker re-seals the file key to a verifier's one-time key, who decrypts the same object", async () => {
    const worker = await lockKeyPair(await generateWorkerKeyPair());
    const verifier = await generateWorkerKeyPair();
    const object = await encryptFile(suite, worker.publicKey, bytes("pdf bytes"));
    const fileKey = await openFileKey(suite, worker, object);
    const grant = await sealBytes(suite, verifier.publicKey, fileKey, SHARE_INFO);
    const received = await openBytes(suite, verifier, grant, SHARE_INFO);
    assert.deepEqual(await decryptWithFileKey(object, received), bytes("pdf bytes"));
    // a grant is bound to its purpose (info) and recipient
    await assert.rejects(openBytes(suite, verifier, grant, FILE_INFO), ContainerError);
    await assert.rejects(openBytes(suite, worker, grant, SHARE_INFO), ContainerError);
  });

  it("password backup: restore gives a working non-extractable key; wrong password and short password refused", async () => {
    const pair = await generateWorkerKeyPair();
    const object = await encryptFile(suite, pair.publicKey, bytes("career"));
    const backup = await createKeyBackup(pair, "correct horse battery");
    const parsed = JSON.parse(backup) as Record<string, string>;
    assert.equal(parsed.iterations, "600000");
    const restored = await restoreKeyBackup(backup, "correct horse battery");
    assert.equal(restored.privateKey.extractable, false);
    assert.deepEqual(await decryptFile(suite, restored, object), bytes("career"));
    await assert.rejects(restoreKeyBackup(backup, "wrong horse battery"), /wrong password/);
    await assert.rejects(createKeyBackup(pair, "short"), /at least 10/);
    const tampered = JSON.stringify({ ...parsed, publicKey: toBase64Url(await exportPublicKey((await generateWorkerKeyPair()).publicKey)) });
    await assert.rejects(restoreKeyBackup(tampered, "correct horse battery"), /wrong password|damaged/);
    await assert.rejects(restoreKeyBackup(JSON.stringify({ ...parsed, iterations: "1000" }), "correct horse battery"), /unsupported/);
  });

  it("helpers: base64url round trip, SHA-256 and the per-issuance PDF decryption proof", async () => {
    const data = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    assert.deepEqual(fromBase64Url(toBase64Url(data)), data);
    assert.equal(await sha256Hex(bytes("abc")), "0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const pdf = bytes("%PDF-1.7 fake");
    const p1 = await pdfDecryptionProof(pdf, "0x" + "01".repeat(32));
    const p2 = await pdfDecryptionProof(pdf, "0x" + "02".repeat(32));
    assert.notEqual(p1, p2);
    assert.notEqual(p1, await sha256Hex(pdf));
  });
});
