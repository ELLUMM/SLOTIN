/**
 * Operator CLI: creates one ADMIN account in the database of the configured deployment (e.g. Sepolia on the
 * server). Public sign-up creates WORKER / EMPLOYER only; scripts/dev-create-admin.ts stays the local seed.
 *
 *   cd backend && npm run admin:create -- --email=admin@example.com
 *
 * - Runs on the server next to the backend (same .env / environment), with an interactive terminal: the
 *   password is typed twice without echo, so it never appears in the shell history, the environment, the
 *   output or a log. Piped input is refused.
 * - Refuses unless the configuration loads (loadEnv) and the database is already bound to the deployment
 *   (start the backend once first: the startup checks bind a new database), and when the email exists.
 * - Adds one row; nothing is changed or deleted. Link the admin wallet afterwards at /wallet: it must be the
 *   JobEscrow admin and CareerSBT owner wallet.
 */
import { loadEnv } from "../src/config/env.ts";
import { createAdminAccount } from "../src/auth/admin-account.ts";
import { createDb } from "../src/db/client.ts";
import { AppError } from "../src/http/errors.ts";

function fail(message: string): never {
  console.error(`REFUSED: ${message}`);
  process.exit(1);
}

/** Reads one line from the terminal without echoing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const done = (err?: Error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("data", onData);
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    input.on("data", onData);
  });
}

if (!process.stdin.isTTY || !process.stdout.isTTY) fail("run this in an interactive terminal (the password is typed, never piped or passed as a variable)");
const emailArg = process.argv.slice(2).find((a) => a.startsWith("--email="));
if (emailArg === undefined) fail("pass --email=<address>");
const email = emailArg.slice("--email=".length);

let env;
try {
  env = loadEnv();
} catch (e) {
  fail((e as Error).message); // names variables only, never values
}
const db = createDb(env.databaseUrl);
try {
  if ((await db.deploymentBinding.findUnique({ where: { id: 1 } })) === null) {
    fail("this database is not bound to a deployment yet; start the backend once (startup checks) and try again");
  }
  console.log(`Network ${env.network}: creating an ADMIN account for ${email.trim().toLowerCase()}`);
  const password = await promptHidden("Password (15+ characters, not shown): ");
  const again = await promptHidden("Repeat the password: ");
  if (password !== again) fail("the passwords differ");
  const user = await createAdminAccount(db, { email, password });
  console.log(`ADMIN account created: id ${user.id}, ${user.email}. Sign in and link the JobEscrow admin / CareerSBT owner wallet at /wallet.`);
} catch (e) {
  if (e instanceof AppError) fail(e.message);
  fail((e as Error).message === "cancelled" ? "cancelled" : "could not create the account");
} finally {
  await db.$disconnect();
}
