/**
 * Creates one ADMIN account in the LOCAL development database (public signup creates WORKER / EMPLOYER only;
 * this is the admin part of the planned seed, brought forward for the M3 Chrome check). Adds a row only:
 * refuses outside CHAIN_NETWORK=localhost / data/local.db and when the email exists. The wallet is linked
 * afterwards through the normal SIWE wallet-link page. The password is read from the environment and never
 * printed or stored in plain text.
 *
 * Usage: ADMIN_EMAIL=admin@slotin.test ADMIN_PASSWORD='<15+ chars>' npm run dev:create-admin
 */
import path from "node:path";
import { hashPassword, passwordProblem } from "../src/auth/password.ts";
import { BACKEND_ROOT, loadEnv } from "../src/config/env.ts";
import { createDb } from "../src/db/client.ts";

const env = loadEnv();
const dbFile = new URL(env.databaseUrl.replace(/^file:/, "file://")).pathname;
if (env.network !== "localhost" || path.resolve(dbFile) !== path.resolve(BACKEND_ROOT, "data", "local.db")) {
  console.error("REFUSED: only for CHAIN_NETWORK=localhost with data/local.db");
  process.exit(1);
}
const email = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? "";
if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
  console.error("set ADMIN_EMAIL");
  process.exit(1);
}
const problem = passwordProblem(password);
if (problem !== null) {
  console.error(`ADMIN_PASSWORD: ${problem}`);
  process.exit(1);
}
const db = createDb(env.databaseUrl);
try {
  if ((await db.user.count({ where: { email } })) > 0) {
    console.error(`REFUSED: ${email} already exists`);
    process.exit(1);
  }
  const user = await db.user.create({ data: { email, passwordHash: await hashPassword(password), role: "ADMIN" } });
  console.log(`ADMIN account created: id ${user.id}, ${user.email} (link the CareerSBT owner wallet at /wallet)`);
} finally {
  await db.$disconnect();
}
