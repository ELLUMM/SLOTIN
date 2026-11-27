/**
 * CareerSBT deployment record (deployments/<network>.career.json, separate from the JobEscrow record) and
 * the checks that tie it to the live chain (DECISIONS.md §15.7). Used by contracts/scripts/deploy-career.ts
 * and verify-career.ts, and later by the backend startup check (CareerContractBinding).
 * No dependencies: callers pass in the ethers functions (EthersLike) as for verify.ts.
 */
import type { CheckResult, EthersLike, ProviderLike } from "./verify.js";

/** 2 (2026-11-27): trustedForwarder added (holder revocation may be gas-sponsored, DECISIONS.md §16 E1). */
export const CAREER_RECORD_VERSION = 2;
export const CAREER_NAME = "SlotIn CareerSBT";
export const CAREER_SYMBOL = "SLOTCAREER";
export const CAREER_DOMAIN_VERSION = "1";
/** Consent policy text whose keccak256 (exact file bytes) is fixed in the contract at deployment. */
export const CONSENT_POLICY_FILE = "shared/career/consent-policy-v1.txt";

export interface CareerDeploymentRecord {
  recordVersion: number;
  network: string;
  chainId: number;
  deployedAt: string;
  deployer: string;
  /** owner at deployment (= JobEscrow admin EOA); may later change through the two-step transfer */
  initialOwner: string;
  address: string;
  deployTxHash: string;
  deployBlock: number;
  deployBlockHash: string;
  runtimeCodeHash: string;
  consentPolicyFile: string;
  consentPolicyHash: string;
  /** ERC-2771 forwarder trusted by the contract (immutable): the Forwarder of the JobEscrow record */
  trustedForwarder: string;
  eip712Domain: { name: string; version: string };
  abi: unknown[];
}

/**
 * Checks that never change after deployment: record format, chainId, deploy block hash, code present with
 * the recorded runtime hash, recorded ABI selectors in the bytecode, name / symbol, EIP-712 domain and
 * policy hash, trusted forwarder. With `expectedPolicyHash` (keccak256 of the policy file) the record must
 * also match it; with `expectedForwarder` (the Forwarder of the JobEscrow record) the trusted forwarder too.
 * The current owner is reported, not compared (it may have been transferred).
 */
export async function verifyCareerDeployment(
  provider: ProviderLike,
  record: CareerDeploymentRecord,
  lib: EthersLike,
  expectedPolicyHash?: string,
  expectedForwarder?: string,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });

  const required = ["address", "deployBlock", "deployBlockHash", "runtimeCodeHash", "consentPolicyHash", "trustedForwarder", "abi"] as const;
  const missing = required.filter((k) => record[k] === undefined);
  const formatOk = record.recordVersion === CAREER_RECORD_VERSION && missing.length === 0;
  check("record format", formatOk, formatOk ? `version ${CAREER_RECORD_VERSION}` : `version ${record.recordVersion}, missing ${missing.join(", ") || "-"}`);
  if (!formatOk) return results;

  const { chainId } = await provider.getNetwork();
  check("chainId", chainId === BigInt(record.chainId), `record ${record.chainId}, chain ${chainId}`);
  const block = await provider.getBlock(record.deployBlock);
  check(
    "deployBlockHash",
    block !== null && block.hash === record.deployBlockHash,
    block === null ? `block ${record.deployBlock} not found (chain reset?)` : `record ${record.deployBlockHash}, chain ${block.hash}`,
  );
  const code = await provider.getCode(record.address);
  check("CareerSBT code", code !== "0x", `${record.address} ${code === "0x" ? "has no code" : `${(code.length - 2) / 2} bytes`}`);
  if (results.some((r) => !r.ok)) return results;

  const actualHash = lib.keccak256(code).toLowerCase();
  check("runtime code hash", actualHash === record.runtimeCodeHash.toLowerCase(), actualHash);

  const absent: string[] = [];
  const iface = new lib.Interface(record.abi);
  const lower = code.toLowerCase();
  iface.forEachFunction((f) => {
    if (!lower.includes(f.selector.slice(2).toLowerCase())) absent.push(f.format());
  });
  check("recorded ABI matches deployed code", absent.length === 0, absent.length === 0 ? "all function selectors found" : `not in bytecode: ${absent.join(", ")}`);

  const sbt = new lib.Contract(record.address, record.abi, provider);
  const [name, symbol, policy, domain, owner, forwarder] = await Promise.all([
    sbt.name() as Promise<string>,
    sbt.symbol() as Promise<string>,
    sbt.CONSENT_POLICY_HASH() as Promise<string>,
    sbt.eip712Domain() as Promise<{ name: string; version: string; chainId: bigint; verifyingContract: string }>,
    sbt.owner() as Promise<string>,
    sbt.trustedForwarder() as Promise<string>,
  ]);
  check("name / symbol", name === CAREER_NAME && symbol === CAREER_SYMBOL, `${name} / ${symbol}`);
  check("consent policy hash (chain = record)", policy.toLowerCase() === record.consentPolicyHash.toLowerCase(), policy);
  if (expectedPolicyHash !== undefined) {
    check("consent policy hash (record = policy file)", record.consentPolicyHash.toLowerCase() === expectedPolicyHash.toLowerCase(), expectedPolicyHash);
  }
  const domainOk =
    domain.name === record.eip712Domain.name &&
    domain.version === record.eip712Domain.version &&
    domain.chainId === BigInt(record.chainId) &&
    domain.verifyingContract.toLowerCase() === record.address.toLowerCase();
  check("EIP-712 domain", domainOk, `${domain.name} v${domain.version}, chain ${domain.chainId}`);
  check("trustedForwarder (chain = record)", forwarder.toLowerCase() === record.trustedForwarder.toLowerCase(), forwarder);
  if (expectedForwarder !== undefined) {
    check("trustedForwarder = JobEscrow record's Forwarder", record.trustedForwarder.toLowerCase() === expectedForwarder.toLowerCase(), expectedForwarder);
  }
  check("owner set", owner !== lib.ZeroAddress, `current owner ${owner}`);
  return results;
}
