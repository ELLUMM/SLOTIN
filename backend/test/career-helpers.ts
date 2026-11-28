/**
 * Career credential test helpers: a fake CareerSBT that follows the contract's rules (consent signature,
 * nonce, deadline, version CAS, revoke invalidating consents) without a node, the worker's side of the flow
 * (key, decrypt, consent), and the AppDeps.career bundle for test apps. Real-chain tests: test/chain.
 */
import { readFileSync } from "node:fs";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { getAddress, keccak256, randomBytes, hexlify, verifyTypedData, Wallet } from "ethers";
import { computeCredentialHash, parseCredentialJson } from "../../shared/career/credential.ts";
import { decryptFile, exportPublicKey, generateWorkerKeyPair, type KeyPair, lockKeyPair, pdfDecryptionProof, toBase64Url } from "../../shared/career/container.ts";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor, encryptionKeyMessage, NO_PREVIOUS_KEY } from "../../shared/career/typed-data.ts";
import type { CareerDeploymentRecord } from "../../shared/deployment/career.ts";
import type { CareerChain, OnchainCredential, ReceiptInfo, Registration, Revocation } from "../src/chain/career.ts";
import type { WorkplaceClassifier } from "../src/modules/credentials/extract/classifier.ts";
import type { StatementParser } from "../src/modules/credentials/extract/statement.ts";
import { MemoryCidStore } from "../src/storage/ipfs.ts";

export const hpke = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
export const POLICY_HASH = keccak256(readFileSync(new URL("../../shared/career/consent-policy-v1.txt", import.meta.url)));

interface TxInput {
  owner: string;
  tokenId: bigint;
  expectedVersion: number;
  jsonHash: string;
  jsonCid: string;
  months: bigint;
  deadline: bigint;
  signature: string;
}

const ZERO = "0x0000000000000000000000000000000000000000";

/** In-memory CareerSBT with the contract's checks. `mine()` adds blocks; `time` is the chain time. */
export class FakeCareerChain implements CareerChain {
  readonly address = getAddress(hexlify(randomBytes(20)));
  readonly chainId = 31337;
  readonly policyHash = POLICY_HASH;
  ownerAddress: string;
  time = BigInt(Math.floor(Date.now() / 1000));
  block = 10;
  available = true;
  private lastToken = 0n;
  private readonly tokens = new Map<string, bigint>();
  private readonly owners = new Map<bigint, string>();
  private readonly creds = new Map<bigint, OnchainCredential>();
  private readonly nonces = new Map<string, bigint>();
  private readonly receipts = new Map<string, { status: number; blockNumber: number; registrations: Registration[]; revocations: Revocation[] }>();
  private readonly revs: Revocation[] = [];
  /** transactions known to the node but not mined yet */
  readonly pending = new Set<string>();
  private readonly regs: (Registration & { owner: string })[] = [];

  constructor(ownerAddress: string) {
    this.ownerAddress = ownerAddress;
  }

  private up() {
    if (!this.available) throw new Error("node down");
  }
  async owner() {
    this.up();
    return this.ownerAddress;
  }
  async tokenOf(owner: string) {
    this.up();
    return this.tokens.get(owner.toLowerCase()) ?? 0n;
  }
  async credentialOf(tokenId: bigint) {
    this.up();
    const c = this.creds.get(tokenId);
    if (c === undefined) throw new Error("NonexistentCredential");
    return { ...c };
  }
  async consentNonce(owner: string) {
    this.up();
    return this.nonces.get(owner.toLowerCase()) ?? 0n;
  }
  async latestBlockTime() {
    this.up();
    return this.time;
  }
  async receipt(txHash: string): Promise<ReceiptInfo | null> {
    this.up();
    const r = this.receipts.get(txHash.toLowerCase());
    if (r === undefined) return null;
    return { ...r, confirmations: this.block - r.blockNumber + 1 };
  }
  async registrations(owner: string) {
    this.up();
    return this.regs.filter((r) => r.owner === owner.toLowerCase()).map(({ owner: _o, ...r }) => r);
  }
  mine(n = 1) {
    this.block += n;
    this.time += BigInt(12 * n);
  }

  /** Executes issue / update like the contract; returns the tx hash (a revert is recorded with status 0). */
  send(tx: TxInput, opts: { pending?: boolean } = {}): string {
    const hash = hexlify(randomBytes(32)).toLowerCase();
    this.mine();
    const ok = this.check(tx);
    let registrations: Registration[] = [];
    if (ok) {
      const key = tx.owner.toLowerCase();
      let tokenId = this.tokens.get(key) ?? 0n;
      if (tokenId === 0n) {
        tokenId = ++this.lastToken;
        this.tokens.set(key, tokenId);
        this.owners.set(tokenId, key);
      }
      const version = tx.expectedVersion + 1;
      this.creds.set(tokenId, { jsonHash: tx.jsonHash.toLowerCase(), months: tx.months, version, status: 1, jsonCid: tx.jsonCid });
      this.nonces.set(key, (this.nonces.get(key) ?? 0n) + 1n);
      registrations = [{ txHash: hash, blockNumber: this.block, tokenId, version, jsonHash: tx.jsonHash.toLowerCase() }];
      this.regs.push({ ...registrations[0], owner: key });
    }
    if (opts.pending) this.pending.add(hash);
    else this.receipts.set(hash, { status: ok ? 1 : 0, blockNumber: this.block, registrations, revocations: [] });
    return hash;
  }

  /** Makes a pending transaction's receipt visible. */
  reveal(hash: string, registrations: Registration[], status = 1) {
    this.pending.delete(hash);
    this.receipts.set(hash, { status, blockNumber: this.block, registrations, revocations: [] });
  }

  async revocations(tokenId: bigint) {
    this.up();
    return this.revs.filter((r) => r.tokenId === tokenId);
  }

  /**
   * revoke(tokenId, expectedVersion) like the contract (ACTIVE + version CAS); returns the tx hash. By default
   * the admin (contract owner) sends it; `by: "holder"` is revokeByHolder (actor = the token's owner, and
   * only the holder may call it — `from` other than the holder reverts).
   */
  sendRevoke(tokenId: bigint, expectedVersion: number, opts: { pending?: boolean; by?: "admin" | "holder"; from?: string } = {}): string {
    const hash = hexlify(randomBytes(32)).toLowerCase();
    this.mine();
    const c = this.creds.get(tokenId);
    const holder = this.owners.get(tokenId);
    const actor = opts.by === "holder" ? getAddress(opts.from ?? holder ?? ZERO) : this.ownerAddress;
    const allowed = opts.by === "holder" ? holder !== undefined && actor.toLowerCase() === holder : true;
    const ok = allowed && c !== undefined && c.status === 1 && c.version === expectedVersion;
    let revocations: Revocation[] = [];
    if (ok) {
      const key = this.owners.get(tokenId)!;
      this.creds.set(tokenId, { ...c, version: c.version + 1, status: 2 });
      this.nonces.set(key, (this.nonces.get(key) ?? 0n) + 1n);
      revocations = [{ txHash: hash, blockNumber: this.block, tokenId, version: c.version + 1, actor }];
      this.revs.push(revocations[0]);
    }
    if (opts.pending) this.pending.add(hash);
    else this.receipts.set(hash, { status: ok ? 1 : 0, blockNumber: this.block, registrations: [], revocations });
    return hash;
  }

  /** Makes a pending revoke visible. */
  revealRevoke(hash: string) {
    this.pending.delete(hash);
    this.receipts.set(hash, { status: 1, blockNumber: this.block, registrations: [], revocations: this.revs.filter((r) => r.txHash === hash) });
  }

  /** Test shortcut: gives `owner` a credential with these months per category (1..5) and status. */
  setCredential(owner: string, months: number[], status: 1 | 2 = 1) {
    const key = owner.toLowerCase();
    let tokenId = this.tokens.get(key) ?? 0n;
    if (tokenId === 0n) {
      tokenId = ++this.lastToken;
      this.tokens.set(key, tokenId);
      this.owners.set(tokenId, key);
    }
    const packed = months.reduce((acc, n, i) => acc | (BigInt(n) << BigInt(16 * i)), 0n);
    const prev = this.creds.get(tokenId);
    this.creds.set(tokenId, { jsonHash: "0x" + "ab".repeat(32), months: packed, version: (prev?.version ?? 0) + 1, status, jsonCid: "bafkrei" + "a".repeat(52) });
    return tokenId;
  }

  /** Revocation sent outside SlotIn's flow: by default the holder's direct revokeByHolder call. */
  revoke(owner: string, by: "admin" | "holder" = "holder") {
    const tokenId = this.tokens.get(owner.toLowerCase())!;
    return this.sendRevoke(tokenId, this.creds.get(tokenId)!.version, { by });
  }

  private check(tx: TxInput): boolean {
    if (this.time > tx.deadline) return false;
    const key = tx.owner.toLowerCase();
    const tokenId = this.tokens.get(key) ?? 0n;
    const current = tokenId === 0n ? 0 : this.creds.get(tokenId)!.version;
    if (tx.expectedVersion !== current) return false;
    if (tokenId !== 0n && this.creds.get(tokenId)!.jsonHash === tx.jsonHash.toLowerCase()) return false;
    const value = {
      owner: getAddress(tx.owner),
      tokenId,
      targetVersion: BigInt(current + 1),
      jsonHash: tx.jsonHash,
      cidHash: keccak256(new TextEncoder().encode(tx.jsonCid)),
      months: tx.months,
      policyHash: this.policyHash,
      nonce: this.nonces.get(key) ?? 0n,
      deadline: tx.deadline,
    };
    try {
      return verifyTypedData(domainFor(CONSENT_DOMAIN, this.chainId, this.address), CONSENT_TYPES, value, tx.signature).toLowerCase() === key;
    } catch {
      return false;
    }
  }
}

export function fakeCareerRecord(chain: FakeCareerChain): CareerDeploymentRecord {
  return {
    recordVersion: 2,
    network: "localhost",
    chainId: chain.chainId,
    deployedAt: new Date().toISOString(),
    deployer: chain.ownerAddress,
    initialOwner: chain.ownerAddress,
    address: chain.address,
    deployTxHash: "0x" + "0".repeat(64),
    deployBlock: 1,
    deployBlockHash: "0x" + "1".repeat(64),
    runtimeCodeHash: "0x" + "2".repeat(64),
    consentPolicyFile: "shared/career/consent-policy-v1.txt",
    consentPolicyHash: chain.policyHash,
    trustedForwarder: "0x" + "3".repeat(40),
    eip712Domain: { name: "SlotIn CareerSBT", version: "1" },
    abi: [],
  };
}

export interface TestCareer {
  record: CareerDeploymentRecord;
  chain: CareerChain;
  ipfs: MemoryCidStore;
  hpke: CipherSuite;
  consentTtlSeconds: number;
  confirmations: number;
  approvedRetentionDays: number;
  /** career PDF extraction (classifier / parsers injected by tests) */
  extraction?: { classifier: WorkplaceClassifier | null; parsers?: readonly StatementParser[]; adminLimit?: number };
}

/** AppDeps.career for test apps (fake chain owned by `owner`, or an unreachable chain by default). */
export function testCareer(chain: CareerChain = new FakeCareerChain(Wallet.createRandom().address), over: Partial<TestCareer> = {}): TestCareer {
  const fake = chain instanceof FakeCareerChain ? chain : new FakeCareerChain(Wallet.createRandom().address);
  return {
    record: fakeCareerRecord(fake),
    chain,
    ipfs: new MemoryCidStore(),
    hpke,
    consentTtlSeconds: 7 * 86400,
    confirmations: 1,
    approvedRetentionDays: 30,
    ...over,
  };
}

// ------------------------------------------------------------------------------------- worker side

export interface WorkerSide {
  wallet: Wallet;
  keys: KeyPair;
  publicKey: string;
}

export async function workerSide(): Promise<WorkerSide> {
  const keys = await lockKeyPair(await generateWorkerKeyPair());
  return { wallet: Wallet.createRandom() as unknown as Wallet, keys, publicKey: toBase64Url(await exportPublicKey(keys.publicKey)) };
}

/** Key registration body; `previous` = the GET /encryption-key value (first registration: NO_PREVIOUS_KEY). */
export const keyRegistration = async (w: WorkerSide, userId: number, chain: Pick<CareerChain, "chainId" | "address">, previous = NO_PREVIOUS_KEY) => ({
  publicKey: w.publicKey,
  signature: await w.wallet.signMessage(encryptionKeyMessage({ chainId: chain.chainId, contract: chain.address, userId, wallet: w.wallet.address, publicKey: w.publicKey, previous })),
});

/** What the worker's browser does before consenting: fetch, decrypt and check both objects, then sign. */
export async function workerConsent(
  w: WorkerSide,
  ipfs: MemoryCidStore,
  chain: CareerChain,
  issuance: { jsonCid: string; pdfCid: string; proofNonce: string; owner: string; tokenId: string | null; targetVersion: number; months: { packed: string }; deadline: string },
) {
  const json = new TextDecoder().decode(await decryptFile(hpke, w.keys, (await ipfs.get(issuance.jsonCid))!));
  const doc = parseCredentialJson(json);
  const pdf = await decryptFile(hpke, w.keys, (await ipfs.get(issuance.pdfCid))!);
  const jsonHash = computeCredentialHash(doc, keccak256);
  const value = {
    owner: issuance.owner,
    tokenId: issuance.tokenId === null ? 0n : BigInt(issuance.tokenId),
    targetVersion: BigInt(issuance.targetVersion),
    jsonHash,
    cidHash: keccak256(new TextEncoder().encode(issuance.jsonCid)),
    months: BigInt(issuance.months.packed),
    policyHash: chain.policyHash,
    nonce: await chain.consentNonce(issuance.owner),
    deadline: BigInt(issuance.deadline),
  };
  const signature = await w.wallet.signTypedData(domainFor(CONSENT_DOMAIN, chain.chainId, chain.address), CONSENT_TYPES, value);
  return { doc, pdf, body: { jsonHash, pdfProof: await pdfDecryptionProof(pdf, issuance.proofNonce), signature } };
}
