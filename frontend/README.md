# SlotIn frontend (MVP, Chrome only)

React + Vite + TypeScript. The dev server runs on http://localhost:5173 (the backend's `APP_ORIGIN`) and
proxies `/api/*` to the backend on port 4000. Shared modules come from `../shared` (no workspaces).

```
npm install
npm run dev        # backend must run separately for login / wallet pages
npm run typecheck
npm run build
```

Worker and employer transactions are gas-sponsored: the wallet signs an EIP-712 ForwardRequest and the
backend relayer submits it (`src/lib/relay.ts` `relayTx()`). Only admin transactions are sent directly from
MetaMask (`src/lib/tx.ts` `sendTx()`). The JWT is kept in sessionStorage.

## M1 browser check (`/dev/crypto-check`, no backend needed)

1. Key: enter a backup password (10+ characters) → "키 생성 + 백업 다운로드 + 저장" → expect PASS and
   `privateKey.extractable = false`. Reload the page → "IndexedDB에서 다시 읽기" → PASS (export blocked).
2. Node → browser: in `backend/`, `npm run career:crypto-check -- encrypt <publicKey shown on the page>`;
   paste the output → "복호화" → PASS with the Node plaintext.
3. Browser → Node: "내 공개키로 암호화" → in `backend/`,
   `CAREER_BACKUP_PASSWORD=<password> npm run career:crypto-check -- decrypt <downloaded backup> <object>` → PASS.
4. Restore: choose the downloaded backup file (same password) → PASS; a wrong password → FAIL message.
5. MetaMask on the local network (chainId 31337): "Consent 서명" → PASS; save the printed JSON to a file and
   run in `contracts/`: `CONSENT_JSON=<file> npx hardhat run scripts/career-consent-check.ts` → 3 × PASS
   (contract digest equals the page's, `issue` accepts the MetaMask signature; in-process network only).
6. "Presentation 서명" → PASS (valid, nonce tampering and other recipient key refused).

## M3 screens

- `/career` (worker): encryption key (generate + backup + register, restore), one-PDF application, consent
  after decrypting the real IPFS files.
- `/admin/career` (admin): review, career entry, approve / reject, issuance (issue / update with MetaMask),
  revocation with an off-chain reason code and details (never on-chain).
- `/my-career` (no sign-in): My Career Wallet. Reads only the chain (through MetaMask) and IPFS gateways,
  with the official CareerSBT fixed at build time (`vite.config.ts`: chain id, address, runtime code hash
  from `contracts/deployments/<network>.career.json`; gateways from `VITE_IPFS_GATEWAYS`, else
  `backend/.env` `IPFS_GATEWAY_URL` + `IPFS_PUBLIC_GATEWAYS` (only these keys are read), else ipfs.io / dweb.link). A REVOKED credential is shown as not valid even when its
  files decrypt. Rebuild / restart the dev server after a CareerSBT redeployment.

## My Career Wallet without SlotIn (manual check)

Needs a real IPFS pinning service (backend `IPFS_STORE=pinata`): with the memory store the files live in the
backend process and disappear with it. The automated version of this check is
`backend: npm run test:chain` ("My Career Wallet check with the backend and database closed").

1. Issue a credential through `/career` and `/admin/career` (backend running, `IPFS_STORE=pinata`).
2. Optionally set `VITE_IPFS_GATEWAYS` to public gateways only (default) and restart `npm run dev`.
3. Stop the backend (Ctrl+C in its terminal) and confirm `http://localhost:5173/api/health` fails.
4. Signed out (or in a fresh tab without a session), open `/my-career` → "MetaMask 연결 후 확인" → expect "유효한 경력증명입니다", every check passed and the
   evidence PDF opening. DevTools → Network: no request to `/api` (only the gateways and
   MetaMask's RPC).
5. In another browser profile without the key: the page asks for the backup file; restoring it gives the same
   result.
6. Revoke the credential (backend on, `/admin/career` → 철회), stop the backend again and repeat 4 →
   "철회된 경력증명입니다 — 유효한 증명으로 인정되지 않습니다", although the files still open.

## M4 screens

- `/jobs` (worker): postings with on-chain state, work terms (hash computed in the browser), apply, accept /
  reject an offer (`acceptHire` with the locally computed terms hash), wage payment result.
- `/employer/jobs` (employer): posting draft → `approve` + `createJob` (deposit) → activation → applicants with
  their CareerSBT qualification → re-check + `hireWorker` → `approveCompletion` after work end.
- `/share#<request>` (worker, no sign-in, works without the backend): answers a verifier's request link with a
  response code (both file keys sealed to the verifier, EIP-712 Presentation signed with MetaMask).
- `/verify.html` (standalone verifier page, no SlotIn backend / login / MetaMask): public summary by wallet
  address, request links (temporary key + nonce + 30-minute expiry kept in this browser), response-code
  verification against the official CareerSBT (public RPC `VITE_PUBLIC_RPC`, default http://127.0.0.1:8545)
  and IPFS. `npm run build` also produces `dist/verify.html` for static hosting (`VITE_SHARE_URL` sets where
  request links point; default: same origin + `/share`).
  Expiry ends the validity of a presentation; it does not take back file keys or data already obtained.

## M4 rehearsal (Chrome)

Terminals: chain already running on 8545 (do not restart) · A `backend: npm start` · B `frontend: npm run dev`.

0. Seed (once): `backend: SEED_EMPLOYER_EMAIL=boss@slotin.test SEED_EMPLOYER_PASSWORD='<15+ chars>' npm run dev:seed-employer`
   → employer account (Hardhat #5 wallet), approved convenience store, on-chain employer role, 1000 SLOT.
   Import Hardhat #5 into MetaMask.
1. Re-activate the revoked credential (no data deleted): worker `/career` → new PDF application → admin
   `/admin/career` → enter the careers again → approve → 발급 준비 (갱신·재활성화, v3 → v4) → worker 파일 확인 →
   동의 → admin "MetaMask로 갱신" → CONFIRMED. `/my-career` → 유효 (v4).
2. External presentation with SlotIn down: stop backend A (Ctrl+C), log out.
   a. Verifier tab: `/verify.html` → 공개 요약 (worker address) → 요청 링크 생성 → 링크 복사.
   b. Worker tab: open the link (`/share#…`) → MetaMask 연결 후 내 경력증명 확인 → 동의하고 응답 코드 만들기 →
      copy the code.
   c. Verifier tab: paste → 검증 → "유효한 경력증명입니다", all checks passed, PDF opens. DevTools Network shows
      only the RPC (8545) and IPFS gateways, no `/api`.
   d. Failure cases: paste the code into another request (other radio) → 실패 (nonce); change one character
      in the code → 실패; create a request, wait or use an old one past 30 minutes → "제시 유효 시간이 지났습니다";
      open an expired link on the worker side → refused.
3. Trade (backend A on again): employer `/employer/jobs` → 공고 등록 (start ≈ +10 min, end ≈ +15 min,
   condition 편의점 ≥ 3개월) → MetaMask approve + createJob → active. Worker `/jobs` → 근무 조건 → 지원.
   Employer → 지원자 보기 (조건 충족) → 채용 제안 (hireWorker). Worker → 수락 (acceptHire). After work end:
   employer → 근무 완료 승인 → worker balance +wage, status 급여 지급 완료.
4. Revoked credential is refused: admin revokes (reason recorded) → worker tries another posting → "경력증명이
   철회됨"; verifier verifies a new response → not possible (worker page shares VALID credentials only) and an
   earlier code → "철회된 경력증명입니다".
