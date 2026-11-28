/**
 * Creation of an ADMIN account by the operator (scripts/create-admin.ts). Public sign-up creates WORKER /
 * EMPLOYER accounts only; this is the only way to add an admin outside the local development seed. It adds one
 * row and never changes or deletes an existing account. The same email and password rules as sign-up apply;
 * the password is only stored as a bcrypt hash and never returned, printed or logged.
 */
import type { Db } from "../db/client.js";
import { AppError } from "../http/errors.js";
import { hashPassword, passwordProblem } from "./password.js";
import { emailSchema } from "./routes.js";

export async function createAdminAccount(db: Db, input: { email: string; password: string }): Promise<{ id: number; email: string }> {
  const parsed = emailSchema.safeParse(input.email);
  if (!parsed.success) throw new AppError(400, "VALIDATION_ERROR", "Invalid email address");
  const problem = passwordProblem(input.password);
  if (problem !== null) throw new AppError(400, "VALIDATION_ERROR", `Password ${problem}`);
  const email = parsed.data;
  if ((await db.user.count({ where: { email } })) > 0) throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
  try {
    const user = await db.user.create({ data: { email, passwordHash: await hashPassword(input.password), role: "ADMIN" } });
    return { id: user.id, email: user.email };
  } catch (e) {
    if ((e as { code?: string })?.code === "P2002") throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
    throw e;
  }
}
