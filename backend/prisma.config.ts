import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "prisma/config";

// Prisma CLI config. No dotenv: .env is read with Node's built-in loader; variables already set in
// the environment (e.g. the test DATABASE_URL) take precedence over the file.
const root = path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(path.join(root, ".env"));
} catch {
  // no .env file: rely on the environment
}

/** `file:` URLs are resolved against the backend directory (same rule as src/config/env.ts). */
function sqliteUrl(url: string | undefined) {
  if (url === undefined || !url.startsWith("file:")) throw new Error("DATABASE_URL must be a file: URL");
  const file = url.slice("file:".length);
  return `file:${path.isAbsolute(file) ? file : path.resolve(root, file)}`;
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: sqliteUrl(process.env.DATABASE_URL) },
});
