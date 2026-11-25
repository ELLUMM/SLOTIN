# SlotIn backend

Node.js 22 · TypeScript 5.9 (ESM) · Express 5 · Prisma 7.10 + SQLite (better-sqlite3 adapter) · ethers v6 · zod.
Run with `tsx`; tests with `node:test`; `.env` is read with Node's built-in `--env-file` (no dotenv).

Stage 7 scope: configuration checks, database schema and migrations, deployment-record and chain
startup checks (runtime code hash, forwarder wiring, relayer privileges, DB ↔ deployment binding),
`GET /health`, `GET /config`, error handling, and the shared terms hashing module (`../shared/terms`).

## Setup

```bash
cd backend
npm ci                      # exact versions from package-lock.json
cp .env.example .env        # local defaults; .env is Git-ignored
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
