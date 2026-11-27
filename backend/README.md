# SlotIn backend

Node.js 22 · TypeScript 5.9 (ESM) · Express 5 · Prisma 7.10 + SQLite (better-sqlite3 adapter) · ethers v6 · zod.
Run with `tsx`; tests with `node:test`; `.env` is read with Node's built-in `--env-file` (no dotenv).

Stage 7 scope: configuration checks, database schema and migrations, deployment-record and chain
startup checks (runtime code hash, forwarder wiring, relayer privileges, DB ↔ deployment binding),
`GET /health`, `GET /config`, error handling, and the shared terms hashing module (`../shared/terms`).

Stage 8 scope: accounts (email + password, bcrypt, JWT), role / wallet guards, in-memory request
limits and wallet linking with an ERC-4361 (SIWE) signature.

## Setup

```bash
cd backend
npm ci                      # exact versions from package-lock.json
cp .env.example .env        # local defaults; .env is Git-ignored
# set JWT_SECRET in .env (random, >= 32 bytes; see the comment in .env.example)
npx prisma generate         # Prisma client -> src/generated/prisma (Git-ignored)
npm run db:deploy           # create data/local.db and apply migrations
```

## Run locally

The backend only starts when the chain, the deployment record, the relayer account and the database
all check out; otherwise it prints the reasons and exits with code 1.

```bash
# terminal A
cd contracts && npm run node

# terminal B (once per node start; deploy only once — a second run replaces the record)
cd contracts && npm run deploy:local

# terminal C
cd backend && npm start
curl localhost:4000/health
curl localhost:4000/config
```

- After restarting the Hardhat node the old deployment no longer exists: redeploy, then the local
  database (bound to the old deployment) must be reset (`dev:reset`, stage 10). The backend refuses to
  start against a different deployment instead of mixing data.
- `/config` exposes only public settings: chain id, contract addresses and ABIs, the forwarder's
  EIP-712 domain and the signature validity. RPC URL, keys and database settings are never returned.

## Accounts and wallet linking (stage 8)

| API | Access | Result |
|---|---|---|
| `POST /auth/signup` `{email, password, role}` | public | 201 `{user}`; role `WORKER` or `EMPLOYER` only; no token |
| `POST /auth/login` `{email, password}` | public | 200 `{token, tokenType: "Bearer", expiresAt, user}` |
| `GET /auth/me` | `Authorization: Bearer <token>` | 200 `{user}` |
| `POST /wallet/nonce` `{address}` | logged in, no wallet yet | 201 `{address, nonce, message, issuedAt, expiresAt}` |
| `POST /wallet/link` `{nonce, signature}` | logged in, no wallet yet | 200 `{user}` with `walletAddress` |

- Passwords: 15+ characters, at most 72 bytes in UTF-8 (longer input is refused, never truncated),
  used exactly as typed; bcrypt cost 12. The hash is never returned.
- Tokens: HS256 JWT (`sub`, `iat`, `exp`, `iss`, `aud`), valid `JWT_EXPIRES_IN` (2 h); the user is read
  from the database on every request. No refresh tokens and no server-side revocation: a stolen token
  stays valid until it expires; logging out means the frontend drops the token.
- Wallet linking: the user signs the returned `message` with `personal_sign` (no transaction, no gas);
  only EOA signatures are accepted. One wallet per account and one account per wallet, no change or
  unlink. Every link attempt uses up its nonce, also a failed one.
- Errors: 400 invalid input / nonce / signature, 401 not authenticated, 403 wrong role or no wallet,
  409 conflicts (email taken, wallet already linked or taken), 429 request limit (`Retry-After`).
- A login attempt counts against the per-email failure limit while it is being checked and is taken
  back if it succeeds, so concurrent attempts cannot exceed the limit.
- Request limits are kept in memory and reset when the server restarts. Client IPs are the TCP peer
  address (`X-Forwarded-For` is not trusted).

## Workplaces, external careers and evidence (stage 9)

| API | Access | Result |
|---|---|---|
| `POST /workplaces` (multipart: `name`, `businessNumber`, `address`, `workCategoryCode`, `document`) | EMPLOYER + wallet | 201 new workplace with a PENDING submission |
| `GET /workplaces`, `GET /workplaces/:id` | owner (`:id` also admins) | workplaces with `status`, `approved` (details in effect), `pending`, history |
| `POST /workplaces/:id/submissions` (multipart, same fields without `businessNumber`) | owner | re-review / re-application (one PENDING at a time) |
| `POST /workplaces/:id/submissions/:sid/cancel` | owner | cancel a PENDING submission |
| `GET /admin/workplace-submissions?status=` | ADMIN | review queue (default `PENDING`, or `ALL`) |
| `POST /admin/workplace-submissions/:id/approve` · `/reject {reason}` | ADMIN, linked wallet = on-chain `admin()` | decision + `employerRole` (`GRANT_EMPLOYER` needed?) |
| `POST /admin/workplaces/:id/revoke {reason}` | ADMIN, linked wallet = on-chain `admin()` | revocation + `employerRole` (`REVOKE_EMPLOYER` needed?) |
| `GET /admin/employer-permissions` | ADMIN | DB approvals vs on-chain `isEmployer`, admin wallet check |
| `PUT/GET /encryption-key`, `POST/GET /career-applications`, `POST /credentials/issuances/:id/consent`, `GET /credentials/revocations` | WORKER + wallet | career credential (stage 9 `/careers` removed; see `src/modules/credentials/*`) |
| `/admin/career-applications…`, `/admin/credentials/issuances…`, `/admin/credentials/revocations…` | ADMIN | review, issuance, revocation with off-chain reason |
| `/postings…`, `/applications`, `/employer/postings` | see `src/modules/postings/routes.ts` | postings, applications, hiring check (MVP M3) |
| `GET /files/:id` | submitter or ADMIN (others 404) | evidence download (`attachment`, `nosniff`, `no-store`); 410 after deletion |

- One review per workplace (business details + industry = work category 1–5 + one evidence file).
  Submissions are never edited; admins approve or reject only. A re-review keeps the approved details in
  effect until the new submission is approved (the old one becomes SUPERSEDED).
- One workplace per account and business number (fixed), one PENDING submission per workplace, one
  approved workplace per business number: enforced by unique keys and CHECK constraints.
- The backend never sends `grantEmployer` / `revokeEmployer`. After the first approved workplace of an
  employer the admin sends `grantEmployer`, after the last revocation `revokeEmployer`, with their own
  wallet; re-check `GET /admin/employer-permissions` right before. The role is read, never stored.
- External career months: APPROVED only, per work category, overlapping days within the same business
  number counted once, different numbers summed, both ends included (KST dates), `floor(days / 30)`.
  APPROVED means "evidence reviewed and approved by an admin", not a certified career.
- Business numbers: format and check digit only. No authenticity lookup with the tax office; careers are
  told apart by the business number. Use fictitious numbers and documents for demos.
- Evidence: PDF / JPG / PNG by magic bytes (this identifies the format only; it does not prove the file
  is safe or genuine), 10 MB per file, 30 MB per request, random names (original names not stored),
  SHA-256 recorded. Stored under `STORAGE_DIR` (git-ignored, never on-chain). Cancel / reject / revoke /
  supersede deletes the original: `deletedAt` blocks access at once, `purgedAt` records the physical
  deletion. A failed unlink is logged with the file id and storage name; files to remove by hand:
  `select id, storageName from EvidenceFile where deletedAt is not null and purgedAt is null;`
- Upload requests are limited per user (`UPLOAD_USER_LIMIT` per `RATE_LIMIT_WINDOW_SECONDS`).

## Trade history, internal career and certificates (IMPLEMENTATION_PLAN B)

Read from the chain on request at one fixed block (events, `getJob`, forwarder domain); nothing is stored.

| Route | Who | Content |
|---|---|---|
| `GET /jobs/:jobId/timeline` | the employer and the hired worker | every JobEscrow event with actor, requester (signer) and submitter, linked offers / cancellations / settlements, terms integrity, deposit and payout |
| `GET /jobs/:jobId/certificate.pdf` | the same | work trade certificate (generated on request, not stored) |
| `GET /workers/:id/history` | the worker (detail); employers the worker applied to (aggregates) | internal SlotIn career (on-chain values, integrity-checked) and trade statistics |
| `GET /employers/:id/history` | any signed-in user (aggregates); the employer (own recent jobs) | trade statistics |
| `GET /career/summary` | the worker | external CareerSBT and internal SlotIn career at one block, kept apart |
| `GET /postings/eligibility`, `GET /postings/:id/eligibility` | the worker | own hiring-condition judgment (QUALIFIED / NOT_QUALIFIED / UNVERIFIABLE; aggregates and basis block only) |

The certificate font is Noto Sans KR (SIL Open Font License 1.1, `assets/fonts/LICENSE-NotoSansKR.txt`).

## Tests

```bash
cd contracts && npm run node          # terminal A (chain tests need a running node ...)
cd contracts && npm run deploy:local  # ... and a deployment of the current contracts
cd backend && npm test                # terminal B
npm run typecheck
```

- `npm test` uses `data/test.db` only (`scripts/test.mjs` sets it; the helpers refuse any other
  database). Setup is non-destructive (`prisma migrate deploy`); tests clear the test tables themselves.
- The tests only read the chain; they do not deploy, move time or send transactions.
- Test wallets and the test JWT secret are generated at run time; no key is written to a file.
- Evidence uploads in tests go to a fresh temporary directory per test app (never `storage/`).
- `npm run test:chain` (stage 9) starts its own Hardhat node on port 8546, deploys fresh contracts from the
  compiled artifacts, sends real `grantEmployer` / `revokeEmployer` from an unlocked test-node account,
  and stops the node. It never uses the development node (8545), its deployment record or `data/local.db`.

## Configuration (`.env`)

| Variable | Meaning |
|---|---|
| `PORT` | HTTP port (default 4000; 0 = any free port) |
| `CHAIN_NETWORK` | `localhost` or `sepolia` (sepolia is enabled at stage 16) |
| `RPC_URL` | JSON-RPC URL (for Sepolia it usually contains an API key — keep it in `.env` only) |
| `DEPLOYMENT_FILE` | deployment record from `contracts/deployments/` |
| `DATABASE_URL` | `file:` URL of the network's SQLite file (`data/local.db`, later `data/sepolia.db`) |
| `RELAYER_ACCOUNT_INDEX` | localhost only: unlocked Hardhat account used as relayer (default 19; no key stored) |
| `RELAYER_PRIVATE_KEY` | sepolia only: dedicated gas-only wallet; public Hardhat keys are refused |
| `SIGNATURE_TTL_SECONDS` | validity of a user's EIP-712 request, counted from the latest block time (600) |
| `LOG_CHUNK_BLOCKS` | trade history: `eth_getLogs` block range per request, 0 = no limit (default localhost 0, sepolia 2000) |
| `JWT_SECRET` | required, random, at least 32 bytes; `.env` only (never committed, never logged) |
| `JWT_EXPIRES_IN` | access token validity, e.g. `2h` (default), `90m` |
| `APP_ORIGIN` | frontend origin used in the wallet-link message (scheme://host[:port]) |
| `WALLET_NONCE_TTL_SECONDS` | validity of a wallet-link nonce (300) |
| `RATE_LIMIT_WINDOW_SECONDS` | window of the request limits below (900) |
| `LOGIN_EMAIL_FAILURE_LIMIT` / `LOGIN_IP_LIMIT` | failed logins per email (10) / login requests per IP (50) |
| `SIGNUP_IP_LIMIT` / `WALLET_NONCE_USER_LIMIT` | signups per IP (20) / nonce requests per user (20) |
| `STORAGE_DIR` | private evidence directory (default `storage`, relative to `backend/`; git-ignored) |
| `UPLOAD_USER_LIMIT` | evidence upload requests per user per window (20) |
