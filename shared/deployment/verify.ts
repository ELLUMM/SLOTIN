/**
 * Deployment record format and the checks that tie a record to the live chain.
 * Shared by the contracts scripts (deploy / verify / smoke) and the backend startup check.
 *
 * This module has no dependencies: callers pass in the ethers functions it needs (EthersLike), so it
 * resolves the same way from contracts/, backend/ and frontend/ without npm workspaces.
 */

/** EIP-712 domain name of the SlotIn forwarder (OpenZeppelin ERC2771Forwarder; domain version is "1"). */
export const FORWARDER_NAME = "SlotInForwarder";

/** Version of the deployment record format written by contracts/scripts/deploy.ts. */
export const RECORD_VERSION = 2;

/** Contracts in a deployment record, in deployment order. */
export const CONTRACT_NAMES = ["Forwarder", "MockToken", "JobEscrow"] as const;
export type ContractName = (typeof CONTRACT_NAMES)[number];

/** Hardhat artifact of each contract (the forwarder is OpenZeppelin's, built from node_modules unmodified). */
export const ARTIFACT_NAMES: Record<ContractName, string> = {
  Forwarder: "ERC2771Forwarder",
  MockToken: "MockToken",
  JobEscrow: "JobEscrow",
};

/** Networks this project deploys to, with the chain id each must report. Sepolia is added at stage 16. */
export const EXPECTED_CHAIN_IDS: Record<string, bigint> = {
  localhost: 31337n,
};

/**
 * Events present in an ABI that the contract never emits, so their topic is not in the bytecode:
 * EIP712DomainChanged() is declared by the ERC-5267 interface; OpenZeppelin EIP712 (used by the
 * forwarder) has an immutable domain and never emits it. Excluded from the ABI-vs-bytecode check only.
 */
const DECLARED_NEVER_EMITTED = new Set(["EIP712DomainChanged()"]);

export interface DeployedContract {
  address: string;
  deployTxHash: string;
  blockNumber: number;
  blockHash: string;
  /** keccak256 of the runtime bytecode read from the chain right after deployment. */
  runtimeCodeHash: string;
  abi: unknown[];
}

/**
 * Deployment record shared with the backend and frontend.
 * `deployBlock`/`deployBlockHash` (the forwarder's deploy block, the first of the deployment) identify
 * this exact deployment and are the start block for event scans: after a local chain restart the
 * addresses can be identical, but the block hash differs, so a stale record is detected.
 * `forwarderDomain` is the EIP-712 domain users sign for (plus the chain id and forwarder address).
 * `admin` is the admin at deployment time; the admin can change later (two-step transfer).
 */
export interface DeploymentRecord {
  recordVersion: number;
  network: string;
  chainId: number;
  deployedAt: string;
  deployer: string;
  admin: string;
  disputeWindowSeconds: number;
  deployBlock: number;
  deployBlockHash: string;
  forwarderDomain: { name: string; version: string };
  contracts: Record<ContractName, DeployedContract>;
}

/** The part of ethers v6 this module uses (pass `import * as ethers from "ethers"`). */
export interface EthersLike {
  // `any`: the ABI and runner types belong to the caller's ethers copy
  Contract: new (address: string, abi: any, runner?: any) => any;
  Interface: new (abi: any) => {
    forEachFunction(cb: (f: { selector: string; format(): string }) => void): void;
    forEachEvent(cb: (e: { topicHash: string; anonymous: boolean; format(): string }) => void): void;
  };
  ZeroAddress: string;
  keccak256(data: string): string;
}

/** The provider methods this module uses (an ethers v6 Provider satisfies it). */
export interface ProviderLike {
  getNetwork(): Promise<{ chainId: bigint }>;
  getBlock(blockNumber: number): Promise<{ hash: string | null } | null>;
  getCode(address: string): Promise<string>;
}

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * "deployment": right after deploying; additionally checks the initial admin state.
 * "runtime": any later time (backend startup, verify:local); compares only what cannot change after
 * deployment, so an admin transfer, granted roles or job activity never block a normal restart.
 */
export type VerifyMode = "deployment" | "runtime";

/** Throws unless the connected chain is the one expected for `networkName`. */
export function assertExpectedChain(networkName: string, chainId: bigint) {
  const expected = EXPECTED_CHAIN_IDS[networkName];
  if (expected === undefined) {
    throw new Error(
      `Network "${networkName}" is not configured for deployment (allowed: ${Object.keys(EXPECTED_CHAIN_IDS).join(", ")})`,
    );
  }
  if (chainId !== expected) {
    throw new Error(`Chain id mismatch for "${networkName}": expected ${expected}, connected ${chainId}`);
  }
}

/**
 * Checks that a deployment record matches the live chain:
 *  - record format (current version, all contracts, forwarder domain, code hashes)
 *  - same chain id; the recorded deploy blocks still have the recorded hashes (chain not reset)
 *  - code exists at each address and hashes to the runtime code hash recorded at deployment
 *    (detects a different contract at the recorded address; it does NOT prove the code deployed at
 *    the time was the reviewed source — see verify:local's build comparison and Etherscan verification)
 *  - the recorded ABI describes the deployed code (function selectors / event topics present)
 *  - immutable wiring and constants: token link, trusted forwarder of both contracts, the forwarder's
 *    EIP-712 domain, DISPUTE_WINDOW, MAX_WORK_CATEGORY_CODE, token symbol / decimals
 *  - in "deployment" mode only: admin == recorded admin and no pending admin
 */
export async function verifyDeployment(
  provider: ProviderLike,
  record: DeploymentRecord,
  lib: EthersLike,
  mode: VerifyMode = "runtime",
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });

  // A record written by an older deployment script lacks fields: reject it as stale.
  const missing: string[] = [];
  if (record.recordVersion !== RECORD_VERSION) missing.push(`recordVersion ${RECORD_VERSION}`);
  for (const n of CONTRACT_NAMES) {
    const c = record.contracts?.[n];
    if (c?.address === undefined) missing.push(n);
    else if (typeof c.runtimeCodeHash !== "string") missing.push(`${n}.runtimeCodeHash`);
  }
  if (record.forwarderDomain === undefined) missing.push("forwarderDomain");
  check("record format", missing.length === 0, missing.length === 0 ? `version ${RECORD_VERSION}` : `missing ${missing.join(", ")} (older record)`);
  if (missing.length > 0) return results;

  const { chainId } = await provider.getNetwork();
  check("chainId", chainId === BigInt(record.chainId), `record ${record.chainId}, chain ${chainId}`);

  const block = await provider.getBlock(record.deployBlock);
  check(
    "deployBlockHash",
    block !== null && block.hash === record.deployBlockHash,
    block === null ? `block ${record.deployBlock} not found (chain reset?)` : `record ${record.deployBlockHash}, chain ${block.hash}`,
  );

  const codes = {} as Record<ContractName, string>;
  for (const name of CONTRACT_NAMES) {
    const c = record.contracts[name];
    const code = await provider.getCode(c.address);
    codes[name] = code;
    check(`${name} code`, code !== "0x", `${c.address} ${code === "0x" ? "has no code" : `${(code.length - 2) / 2} bytes`}`);
    const b = await provider.getBlock(c.blockNumber);
    check(`${name} deploy block hash`, b !== null && b.hash === c.blockHash, `block ${c.blockNumber}`);
  }

  // The remaining checks need the recorded contracts to exist; stop early on a stale record.
  if (results.some((r) => !r.ok)) return results;

  // Runtime bytecode is immutable, so it must still hash to the value recorded at deployment.
  for (const name of CONTRACT_NAMES) {
    const recorded = record.contracts[name].runtimeCodeHash.toLowerCase();
    const actual = lib.keccak256(codes[name]).toLowerCase();
    check(`${name} runtime code hash`, actual === recorded, actual === recorded ? recorded : `record ${recorded}, chain ${actual}`);
  }

  // The recorded ABI must describe the deployed code: every function selector (dispatcher PUSH4)
  // and event topic (PUSH32) of the ABI appears literally in the runtime bytecode. An ABI from
  // another build (e.g. acceptHire(uint256) vs acceptHire(uint256,uint32)) names functions or
  // events the deployed code does not contain. Custom error selectors are not checked: the
  // optimizer does not always keep them as literals.
  for (const name of CONTRACT_NAMES) {
    const code = codes[name].toLowerCase();
    const absent: string[] = [];
    const iface = new lib.Interface(record.contracts[name].abi);
    const expectIn = (id: string, label: string) => {
      if (!code.includes(id.slice(2).toLowerCase())) absent.push(label);
    };
    iface.forEachFunction((f) => expectIn(f.selector, f.format()));
    iface.forEachEvent((e) => {
      if (!e.anonymous && !DECLARED_NEVER_EMITTED.has(e.format())) expectIn(e.topicHash, e.format());
    });
    check(
      `${name} recorded ABI matches deployed code`,
      absent.length === 0,
      absent.length === 0 ? "all function selectors / event topics found in bytecode" : `not in bytecode: ${absent.join(", ")}`,
    );
  }

  // The state checks below call the contracts through the recorded ABI; stop if it does not fit.
  if (results.some((r) => !r.ok)) return results;

  // Any call that fails (e.g. a function missing from the recorded ABI) is reported as a failed check.
  try {
    const escrow = new lib.Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi, provider);
    const token = new lib.Contract(record.contracts.MockToken.address, record.contracts.MockToken.abi, provider);
    const forwarder = new lib.Contract(record.contracts.Forwarder.address, record.contracts.Forwarder.abi, provider);
    const forwarderAddress = record.contracts.Forwarder.address;

    // ERC-2771 wiring: both contracts trust exactly the recorded forwarder (immutable, no setter)
    const escrowForwarder: string = await escrow.trustedForwarder();
    check("JobEscrow.trustedForwarder == Forwarder", escrowForwarder === forwarderAddress, escrowForwarder);
    const tokenForwarder: string = await token.trustedForwarder();
    check("MockToken.trustedForwarder == Forwarder", tokenForwarder === forwarderAddress, tokenForwarder);
    // EIP-712 domain users sign for (ERC-5267)
    const d = await forwarder.eip712Domain();
    const domainOk =
      d.name === record.forwarderDomain.name &&
      d.version === record.forwarderDomain.version &&
      d.chainId === chainId &&
      d.verifyingContract === forwarderAddress;
    check("Forwarder EIP-712 domain", domainOk, `${d.name} v${d.version}, chainId ${d.chainId}, ${d.verifyingContract}`);

    const linked: string = await escrow.token();
    check("JobEscrow.token == MockToken", linked === record.contracts.MockToken.address, linked);
    const window: bigint = await escrow.DISPUTE_WINDOW();
    check("JobEscrow.DISPUTE_WINDOW == 72h", window === 259_200n && Number(window) === record.disputeWindowSeconds, `${window}s`);
    const maxCategory: bigint = await escrow.MAX_WORK_CATEGORY_CODE();
    check("JobEscrow.MAX_WORK_CATEGORY_CODE == 5", maxCategory === 5n, `${maxCategory}`);
    const symbol: string = await token.symbol();
    check("MockToken.symbol == SLOT", symbol === "SLOT", symbol);
    const decimals: bigint = await token.decimals();
    check("MockToken.decimals == 18", decimals === 18n, `${decimals}`);

    if (mode === "deployment") {
      // Initial state, valid only right after deployment (the admin may be transferred later).
      const admin: string = await escrow.admin();
      check("JobEscrow.admin == recorded admin (initial)", admin === record.admin, admin);
      const pending: string = await escrow.pendingAdmin();
      check("JobEscrow.pendingAdmin == 0x0 (initial)", pending === lib.ZeroAddress, pending);
    }
  } catch (e) {
    check("contract state readable with recorded ABI", false, (e as Error).message.split("\n")[0]);
  }

  return results;
}

export function printResults(results: CheckResult[], log: (line: string) => void = console.log) {
  for (const r of results) log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.detail})`);
  return results.every((r) => r.ok);
}
