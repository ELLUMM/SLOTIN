/**
 * Wallet-link message (stage 8): ERC-4361 (Sign-In with Ethereum) text built with the `siwe` library and
 * signed with EIP-191 personal_sign. Only EOA signatures are accepted: no provider is given to siwe, so
 * its ERC-1271 (smart contract wallet) path always fails.
 *
 * The server builds the whole message from validated configuration (APP_ORIGIN, the deployment's chain
 * id) and stores it; verification only ever uses that stored original and re-checks every field.
 */
import { verifyMessage } from "ethers";
import { SiweMessage } from "siwe";

/** ERC-4361 statements must be ASCII; the purpose and the account id, no email or other personal data. */
export const linkStatement = (userId: number) => `Link this wallet to SlotIn account #${userId}.`;

export interface LinkMessageParams {
  appOrigin: string;
  chainId: number;
  userId: number;
  address: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}

const originParts = (appOrigin: string) => {
  const url = new URL(appOrigin);
  return { scheme: url.protocol.slice(0, -1), domain: url.host, uri: url.origin };
};

export function buildLinkMessage(p: LinkMessageParams): string {
  const { scheme, domain, uri } = originParts(p.appOrigin);
  return new SiweMessage({
    scheme,
    domain,
    address: p.address,
    statement: linkStatement(p.userId),
    uri,
    version: "1",
    chainId: p.chainId,
    nonce: p.nonce,
    issuedAt: p.issuedAt.toISOString(),
    expirationTime: p.expiresAt.toISOString(),
  }).prepareMessage();
}

export interface StoredLinkNonce {
  userId: number;
  address: string;
  nonce: string;
  message: string;
  expiresAt: Date;
}

/**
 * True if `signature` is the EOA signature of the stored message by the address the nonce was issued for,
 * and the stored message still matches the expected domain, URI, chain id, nonce, statement and expiry at
 * server time `now`.
 */
export async function verifyLinkSignature(
  stored: StoredLinkNonce,
  signature: string,
  expected: { appOrigin: string; chainId: number },
  now: Date,
): Promise<boolean> {
  let parsed: SiweMessage;
  try {
    parsed = new SiweMessage(stored.message);
  } catch {
    return false;
  }
  const { scheme, domain, uri } = originParts(expected.appOrigin);
  const fieldsMatch =
    parsed.prepareMessage() === stored.message && // the text signed is exactly the stored original
    parsed.scheme === scheme &&
    parsed.domain === domain &&
    parsed.uri === uri &&
    parsed.version === "1" &&
    parsed.chainId === expected.chainId &&
    parsed.nonce === stored.nonce &&
    parsed.address === stored.address &&
    parsed.statement === linkStatement(stored.userId) &&
    parsed.expirationTime === stored.expiresAt.toISOString() &&
    parsed.notBefore === undefined &&
    parsed.resources === undefined;
  if (!fieldsMatch) return false;

  try {
    if (verifyMessage(stored.message, signature) !== stored.address) return false; // malformed -> throws
  } catch {
    return false;
  }
  const result = await parsed.verify(
    { signature, scheme, domain, nonce: stored.nonce, time: now.toISOString() },
    { suppressExceptions: true },
  );
  return result.success;
}
