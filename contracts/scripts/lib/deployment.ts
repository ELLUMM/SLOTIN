import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, Interface, ZeroAddress, type InterfaceAbi, type Provider } from "ethers";

/** Networks this project deploys to, with the chain id each must report. Sepolia is added at stage 16. */
export const EXPECTED_CHAIN_IDS: Record<string, bigint> = {
  localhost: 31337n,
};

export interface DeployedContract {
  address: string;
  deployTxHash: string;
  blockNumber: number;
  blockHash: string;
  abi: InterfaceAbi;
}

/**
 * Deployment record shared with the backend and frontend.
 * `deployBlock`/`deployBlockHash` identify this exact deployment: after a local chain restart the
 * addresses can be identical, but the block hash differs, so a stale record is detected.
 */
export interface DeploymentRecord {
  network: string;
  chainId: number;
  deployedAt: string;
  deployer: string;
  admin: string;
  disputeWindowSeconds: number;
  deployBlock: number;
  deployBlockHash: string;
  contracts: {
    MockToken: DeployedContract;
    JobEscrow: DeployedContract;
  };
}

const deploymentsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "deployments");

export function deploymentPath(networkName: string) {
  return path.join(deploymentsDir, `${networkName}.json`);
}

/**
 * Replaces the whole record atomically (write temp file, then rename). Nothing from a previous
 * deployment is merged or kept, so old and new deployment information can never be mixed.
 */
export async function writeDeployment(record: DeploymentRecord) {
  await mkdir(deploymentsDir, { recursive: true });
  const target = deploymentPath(record.network);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(record, null, 2) + "\n", "utf8");
  await rename(temp, target);
  return target;
}

export async function readDeployment(networkName: string): Promise<DeploymentRecord> {
  const raw = await readFile(deploymentPath(networkName), "utf8");
  return JSON.parse(raw) as DeploymentRecord;
}

/** Throws unless the connected chain is the one expected for `networkName`. */
export function assertExpectedChain(networkName: string, chainId: bigint) {
  const expected = EXPECTED_CHAIN_IDS[networkName];
  if (expected === undefined) {
    throw new Error(`Network "${networkName}" is not configured for deployment (allowed: ${Object.keys(EXPECTED_CHAIN_IDS).join(", ")})`);
  }
  if (chainId !== expected) {
    throw new Error(`Chain id mismatch for "${networkName}": expected ${expected}, connected ${chainId}`);
  }
}

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Checks that a deployment record matches the live chain: same chain id, the recorded deploy blocks
 * still have the recorded hashes (i.e. the chain was not reset), contract code exists at both
 * addresses, and the contracts are wired and initialised as expected.
 * Uses only ethers and the ABI stored in the record, so the backend can run the same checks.
 */
export async function verifyDeployment(provider: Provider, record: DeploymentRecord): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });

  const { chainId } = await provider.getNetwork();
  check("chainId", chainId === BigInt(record.chainId), `record ${record.chainId}, chain ${chainId}`);

  const block = await provider.getBlock(record.deployBlock);
  check(
    "deployBlockHash",
    block !== null && block.hash === record.deployBlockHash,
    block === null ? `block ${record.deployBlock} not found (chain reset?)` : `record ${record.deployBlockHash}, chain ${block.hash}`,
  );

  for (const name of ["MockToken", "JobEscrow"] as const) {
    const c = record.contracts[name];
    const code = await provider.getCode(c.address);
    check(`${name} code`, code !== "0x", `${c.address} ${code === "0x" ? "has no code" : `${(code.length - 2) / 2} bytes`}`);
    const b = await provider.getBlock(c.blockNumber);
    check(`${name} deploy block hash`, b !== null && b.hash === c.blockHash, `block ${c.blockNumber}`);
  }

  // The remaining checks need the recorded contracts to exist; stop early on a stale record.
  if (results.some((r) => !r.ok)) return results;

  // The recorded ABI must describe the deployed code: every function selector (dispatcher PUSH4)
  // and event topic (PUSH32) of the ABI appears literally in the runtime bytecode. An ABI from
  // another build (e.g. acceptHire(uint256) vs acceptHire(uint256,uint32)) names functions or
  // events the deployed code does not contain. Custom error selectors are not checked: the
  // optimizer does not always keep them as literals.
  for (const name of ["MockToken", "JobEscrow"] as const) {
    const c = record.contracts[name];
    const code = (await provider.getCode(c.address)).toLowerCase();
    const missing: string[] = [];
    const iface = new Interface(c.abi);
    const expect = (id: string, label: string) => {
      if (!code.includes(id.slice(2).toLowerCase())) missing.push(label);
    };
    iface.forEachFunction((f) => expect(f.selector, f.format()));
    iface.forEachEvent((e) => {
      if (!e.anonymous) expect(e.topicHash, e.format());
    });
    check(
      `${name} recorded ABI matches deployed code`,
      missing.length === 0,
      missing.length === 0 ? "all function selectors / event topics found in bytecode" : `not in bytecode: ${missing.join(", ")}`,
    );
  }

  // The state checks below call the contracts through the recorded ABI; stop if it does not fit.
  if (results.some((r) => !r.ok)) return results;

  // Any call that fails (e.g. a function missing from the recorded ABI) is reported as a failed check.
  try {
    const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi, provider);
    const token = new Contract(record.contracts.MockToken.address, record.contracts.MockToken.abi, provider);

    const linked: string = await escrow.token();
    check("JobEscrow.token == MockToken", linked === record.contracts.MockToken.address, linked);
    const admin: string = await escrow.admin();
    check("JobEscrow.admin == recorded admin", admin === record.admin, admin);
    const pending: string = await escrow.pendingAdmin();
    check("JobEscrow.pendingAdmin == 0x0", pending === ZeroAddress, pending);
    const window: bigint = await escrow.DISPUTE_WINDOW();
    check("JobEscrow.DISPUTE_WINDOW == 72h", window === 259_200n && Number(window) === record.disputeWindowSeconds, `${window}s`);
    const maxCategory: bigint = await escrow.MAX_WORK_CATEGORY_CODE();
    check("JobEscrow.MAX_WORK_CATEGORY_CODE == 6", maxCategory === 6n, `${maxCategory}`);
    const symbol: string = await token.symbol();
    check("MockToken.symbol == SLOT", symbol === "SLOT", symbol);
    const decimals: bigint = await token.decimals();
    check("MockToken.decimals == 18", decimals === 18n, `${decimals}`);
  } catch (e) {
    check("JobEscrow / MockToken state readable with recorded ABI", false, (e as Error).message.split("\n")[0]);
  }

  return results;
}

export function printResults(results: CheckResult[]) {
  for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.detail})`);
  return results.every((r) => r.ok);
}
