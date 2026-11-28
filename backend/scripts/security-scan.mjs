// Secret and hygiene scan (DECISIONS.md §16, security). No dependencies. Prints ONLY counts, rule names and
// file paths — never a matched value or a line of a file.
//
//  1. files a commit could contain (Git-tracked + untracked not ignored): forbidden paths (.env, databases,
//     deployment records, evidence storage, generated Prisma client, docs/, SLOTIN_HANDOFF.md, CLAUDE.md)
//  2. the same files + frontend/dist (build output): secret-shaped patterns
//  3. exact values of the secret keys in backend/.env (read here, compared, never printed) in those files and dist
//  4. frontend/src: XSS sinks and target=_blank without rel=noopener
//  5. --history: secret-shaped patterns in every commit of the Git history (git log -p --all)
//
// Usage: npm run security:scan [-- --history]     exit 1 when anything is found
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 1 << 30 });

const FORBIDDEN = [
  [/(^|\/)\.env(\.[^/]*)?$/, ".env file", (p) => !p.endsWith(".env.example")],
  [/\.(db|db-journal|sqlite|sqlite3)$/, "database file"],
  [/^contracts\/deployments\/(?!archive\/).*\.json$/, "deployment record"],
  [/^contracts\/deployments\/archive\//, "archived deployment record"],
  [/^backend\/storage\//, "evidence storage"],
  [/^backend\/data\//, "database / backup folder"],
  [/^backend\/src\/generated\//, "generated Prisma client"],
  [/^docs\//, "planning documents"],
  [/^SLOTIN_HANDOFF\.md$/, "handoff document"],
  [/(^|\/)dist\//, "build output"],
];

// secret shapes (values never printed); placeholders such as <...> or empty values do not match
const PATTERNS = [
  ["JWT / Pinata token", /eyJhbGciOi[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ["private key assignment", /(private[_ ]?key|secret|mnemonic)["']?\s*[:=]\s*["']?(0x)?[0-9a-fA-F]{64}\b/gi],
  ["PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["secret env assignment", /^\s*(JWT_SECRET|PINATA_JWT|RELAYER_PRIVATE_KEY|SEED_PASSWORD|ADMIN_PASSWORD|[A-Z_]*API_KEY|[A-Z_]*_SECRET)\s*=\s*(?!["']?<)(?!\s*$)["']?[^\s"'#]{8,}/gm],
  ["RPC URL with key", /https:\/\/[a-z0-9.-]*(infura\.io\/v3|alchemy\.com\/v2|quiknode\.pro|ankr\.com\/[a-z_]+)\/[A-Za-z0-9_-]{16,}/g],
  ["AWS access key", /AKIA[0-9A-Z]{16}/g],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/g],
  ["mnemonic assignment", /(mnemonic|seed[_ ]?phrase)["']?\s*[:=]\s*["'][a-z]+( [a-z]+){11,23}["']/gi],
];
const SECRET_KEYS = /^(JWT_SECRET|PINATA_JWT|RELAYER_PRIVATE_KEY|SEED_PASSWORD|ADMIN_PASSWORD|DEPLOYER_PRIVATE_KEY|[A-Z_]*API_KEY|[A-Z_]*_SECRET|[A-Z_]*PRIVATE_KEY|[A-Z_]*MNEMONIC|[A-Z_]*TOKEN)$/;

const findings = [];
const add = (rule, where) => findings.push({ rule, where });
const isText = (buf) => !buf.subarray(0, 8000).includes(0);

// 1. candidate files
const candidates = [...new Set([...git("ls-files", "-z").split("\0"), ...git("ls-files", "-z", "--others", "--exclude-standard").split("\0")])].filter(Boolean).filter((p) => fs.existsSync(path.join(repo, p)));
for (const p of candidates) for (const [re, rule, extra] of FORBIDDEN) if (re.test(p) && (extra === undefined || extra(p))) add(`forbidden path: ${rule}`, p);

// files to read: candidates + build output
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(repo, path.join(e.parentPath, e.name))) : []);
const dist = listDir(path.join(repo, "frontend", "dist"));
const scanned = [...candidates, ...dist];

// 3. exact local secret values (never printed)
const values = [];
const envFile = path.join(repo, "backend", ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m === null || !SECRET_KEYS.test(m[1])) continue;
    const v = m[2].trim().replace(/^["']|["']$/g, "");
    if (v.length >= 12) values.push({ key: m[1], value: v });
  }
}

// local files that must stay out of commits but may exist untracked (warning only)
const warnings = [];
const tracked = new Set(git("ls-files", "-z").split("\0"));
if (tracked.has("CLAUDE.md")) add("forbidden path: local assistant rules (tracked)", "CLAUDE.md");
else if (candidates.includes("CLAUDE.md")) warnings.push("CLAUDE.md is untracked and not ignored: keep it out of commits");

// 2. + 3.
for (const p of scanned) {
  const full = path.join(repo, p);
  const buf = fs.readFileSync(full);
  if (!isText(buf)) continue;
  const text = buf.toString("utf8");
  for (const [rule, re] of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) add(`pattern: ${rule}`, p);
  }
  for (const { key, value } of values) if (text.includes(value)) add(`value of backend/.env ${key}`, p);
  // Pinata API key responses contain "scopedKey"; it must never reach the build
  if (p.startsWith("frontend/dist/") && text.includes("scopedKey")) add("pattern: Pinata scoped key", p);
}

// 4. frontend sinks (rel=noreferrer implies noopener)
const SINKS = [
  ["dangerouslySetInnerHTML", /dangerouslySetInnerHTML/g],
  ["innerHTML / outerHTML / insertAdjacentHTML", /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/g],
  ["eval / new Function / document.write", /\beval\s*\(|new Function\s*\(|document\.write\s*\(/g],
];
for (const p of candidates.filter((x) => x.startsWith("frontend/src/") && /\.(t|j)sx?$/.test(x))) {
  const text = fs.readFileSync(path.join(repo, p), "utf8");
  for (const [rule, re] of SINKS) {
    re.lastIndex = 0;
    if (re.test(text)) add(`frontend sink: ${rule}`, p);
  }
  for (const tag of text.match(/<a\b[^>]*target=["{]+_blank[^>]*>/g) ?? []) if (!/rel=["{][^"}]*(noopener|noreferrer)/.test(tag)) add("frontend: target=_blank without rel=noopener", p);
}

// 5. history
let commits = null;
if (process.argv.includes("--history")) {
  commits = Number(git("rev-list", "--all", "--count").trim());
  const log = git("log", "-p", "--all", "--no-color", "--format=commit %H");
  let current = "";
  const hit = new Set();
  for (const chunk of log.split(/^commit ([0-9a-f]{40})$/m)) {
    if (/^[0-9a-f]{40}$/.test(chunk)) {
      current = chunk;
      continue;
    }
    const added = chunk.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");
    for (const [rule, re] of PATTERNS) {
      re.lastIndex = 0;
      if (re.test(added)) hit.add(`${rule}@${current.slice(0, 7)}`);
    }
    for (const { key, value } of values) if (added.includes(value)) hit.add(`value of ${key}@${current.slice(0, 7)}`);
  }
  for (const h of hit) add(`history: ${h.split("@")[0]}`, `commit ${h.split("@")[1]}`);
  const paths = git("log", "--all", "--name-only", "--format=").split("\n").filter(Boolean);
  for (const p of new Set(paths)) for (const [re, rule, extra] of FORBIDDEN) if (re.test(p) && (extra === undefined || extra(p))) add(`history: forbidden path: ${rule}`, p);
}

for (const w of warnings) console.log(`warning: ${w}`);
console.log(`scanned: ${candidates.length} commit-candidate files, ${dist.length} build files${commits === null ? "" : `, ${commits} commits`}; ${values.length} local secret values compared (not shown)`);
if (findings.length === 0) {
  console.log("findings: 0");
} else {
  console.log(`findings: ${findings.length}`);
  for (const f of findings) console.log(`  ${f.rule}: ${f.where}`);
  process.exitCode = 1;
}
