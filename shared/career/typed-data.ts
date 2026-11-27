/**
 * EIP-712 typed data of the career credential (DECISIONS.md §15.6, §15.8), shared by the backend, the
 * worker's wallet screens and the external verifier.
 *  - Consent: verified on-chain by CareerSBT (domain "SlotIn CareerSBT" v1, chainId, CareerSBT address)
 *  - Presentation: the worker's answer to an external verifier's request, verified off-chain by the
 *    verifier page (domain "SlotIn Career Presentation" v1, chainId, CareerSBT address); it binds the
 *    request nonce, expiry, the verifier's one-time public key and the shared CIDs to the current token.
 */
export const CONSENT_DOMAIN = { name: "SlotIn CareerSBT", version: "1" } as const;

export const CONSENT_TYPES = {
  Consent: [
    { name: "owner", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "targetVersion", type: "uint32" },
    { name: "jsonHash", type: "bytes32" },
    { name: "cidHash", type: "bytes32" },
    { name: "months", type: "uint80" },
    { name: "policyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

export const PRESENTATION_DOMAIN = { name: "SlotIn Career Presentation", version: "1" } as const;

export const PRESENTATION_TYPES = {
  Presentation: [
    { name: "owner", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "version", type: "uint32" },
    { name: "jsonHash", type: "bytes32" },
    { name: "jsonCidHash", type: "bytes32" },
    { name: "pdfCidHash", type: "bytes32" },
    { name: "recipientKeyHash", type: "bytes32" },
    { name: "nonce", type: "bytes32" },
    { name: "expiresAt", type: "uint256" },
  ],
};

export const domainFor = (base: { name: string; version: string }, chainId: number | bigint, verifyingContract: string) => ({
  ...base,
  chainId: BigInt(chainId),
  verifyingContract,
});

/**
 * Text the worker signs with the linked wallet (personal_sign) to register a file-encryption public key.
 * The backend rebuilds the same text and checks that the signer is the account's linked wallet.
 * `previous` is keccak256 of the signature of the registration currently in effect (NO_PREVIOUS_KEY for the
 * first one), so every signature is valid against exactly one registration state: once the key changes, an
 * older signature can no longer be replayed to bring back an earlier key.
 */
export const NO_PREVIOUS_KEY = "none";
export function encryptionKeyMessage(p: { chainId: number; contract: string; userId: number; wallet: string; publicKey: string; previous: string }) {
  return [
    "SlotIn 경력 파일 암호화 공개키 등록",
    "",
    "이 서명은 트랜잭션이 아니며 가스비가 들지 않습니다.",
    "등록한 공개키로 경력 JSON과 증빙 PDF가 암호화됩니다. 비밀키는 이 브라우저와 백업 파일에만 있습니다.",
    "",
    `Chain ID: ${p.chainId}`,
    `CareerSBT: ${p.contract}`,
    `Account: ${p.userId}`,
    `Wallet: ${p.wallet}`,
    `Public key: ${p.publicKey}`,
    `Previous registration: ${p.previous}`,
  ].join("\n");
}
