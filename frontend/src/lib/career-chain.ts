/**
 * CareerSBT reads through MetaMask's provider (no SlotIn backend) and the build-time trust settings.
 * Used by My Career Wallet and by the worker's consent screen (consent nonce).
 */
import { type BrowserProvider, Contract, keccak256 } from "ethers";
import type { CareerReader, CareerTrust } from "../../../shared/career/verify.ts";

export const CAREER_ABI = [
  "function tokenOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function consentNonce(address owner) view returns (uint256)",
  "function credentialOf(uint256 tokenId) view returns (tuple(bytes32 jsonHash, uint80 months, uint32 version, uint40 issuedAt, uint40 updatedAt, uint8 status, string jsonCid))",
  "function issue(address owner, bytes32 jsonHash, string jsonCid, uint80 months, uint256 deadline, bytes signature) returns (uint256)",
  "function update(uint256 tokenId, uint32 expectedVersion, bytes32 jsonHash, string jsonCid, uint80 months, uint256 deadline, bytes signature)",
  "function revoke(uint256 tokenId, uint32 expectedVersion)",
];

export const TRUST: CareerTrust | null = __CAREER_TRUST__;
export const GATEWAYS: string[] = __IPFS_GATEWAYS__;

export function careerReader(provider: BrowserProvider, trust: CareerTrust): CareerReader {
  const sbt = new Contract(trust.address, CAREER_ABI, provider);
  return {
    chainId: async () => (await provider.getNetwork()).chainId,
    codeHash: async () => keccak256(await provider.getCode(trust.address)),
    tokenOf: (o) => sbt.getFunction("tokenOf")(o) as Promise<bigint>,
    ownerOf: (t) => sbt.getFunction("ownerOf")(t) as Promise<string>,
    credentialOf: async (t) => {
      const c = await sbt.getFunction("credentialOf")(t);
      return { jsonHash: c.jsonHash as string, months: c.months as bigint, version: Number(c.version), status: Number(c.status), jsonCid: c.jsonCid as string };
    },
  };
}
