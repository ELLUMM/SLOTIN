/**
 * Local development reset (DECISIONS.md §11, §16). Only for the local Hardhat chain and backend/data/local.db.
 *
 * Before running: stop the backend, then RESTART the Hardhat node yourself (`cd contracts && npm run node`).
 * This script never restarts or resets the node; it refuses unless the node is a new chain (block 0).
 *
 *   npm run dev:reset                                    plan only: checks and targets, nothing is changed
 *   DEV_RESET_CONFIRM=localhost-31337 DEV_RESET_SEED=demo SEED_PASSWORD='<15+ chars>' npm run dev:reset
 *
 * DEV_RESET_SEED: basic (admin only, default) | demo. SEED_PASSWORD is the common password of the seeded
 * accounts; it is never printed. Steps and safeguards: scripts/lib/reset.ts.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { BACKEND_ROOT, type Env, loadEnv } from "../src/config/env.ts";
import { DEV_DB_ARCHIVE, DEV_RECORD_ARCHIVE, recoveryText, ResetError, runReset } from "./lib/reset.ts";

const CONTRACTS = path.resolve(BACKEND_ROOT, "..", "contracts");

function run(script: string, extra: Record<string, string>, log: (l: string) => void) {
  log(`contracts: npm run ${script}`);
  // minimal environment: none of the backend .env values (JWT secret, Pinata key, ...) reach the child
  const base = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "USER", "SHELL"].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
  const r = spawnSync("npm", ["run", "--silent", script], { cwd: CONTRACTS, env: { ...base, ...extra }, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`npm run ${script} failed (exit ${r.status})`);
}

let env: Env;
try {
  env = loadEnv();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const log = (l: string) => console.log(l);
try {
  const result = await runReset({
    profile: "dev",
    env,
    source: process.env,
    paths: {
      databaseFile: env.databaseUrl.slice("file:".length),
      recordFile: env.deploymentFile,
      careerRecordFile: env.career.deploymentFile,
      storageDir: env.storageDir,
      dbArchiveDir: DEV_DB_ARCHIVE,
      recordArchiveDir: DEV_RECORD_ARCHIVE,
      storageArchiveDir: path.join(DEV_DB_ARCHIVE, "storage"),
    },
    confirm: process.env.DEV_RESET_CONFIRM,
    seed: process.env.DEV_RESET_SEED ?? "basic",
    seedPassword: process.env.SEED_PASSWORD,
    // existing G1 scripts: they archive + compare the old records, verify the new deployment, then write
    deploy: async (l) => {
      run("deploy:local", { DEPLOY_FORCE: "1" }, l);
      run("deploy:career:local", { CAREER_FORCE: "1" }, l);
      run("verify:local", {}, l);
      run("verify:career:local", {}, l);
    },
    log,
  });
  const pre = result.preflight;
  console.log("\n검사:");
  for (const c of pre.checks) console.log(`  ${c.ok ? "OK  " : "FAIL"} ${c.name} — ${c.detail}`);
  if (result.mode === "plan") {
    console.log("\n계획(아무것도 바꾸지 않았습니다):");
    const db = pre.targets.database;
    console.log(`  DB ${env.databaseUrl.slice("file:".length)}: ${db.exists ? `있음 → 백업 후 보관 폴더로 이동, 새 DB 생성 (${Object.entries(db.tables ?? {}).filter(([, n]) => n > 0).map(([t, n]) => `${t} ${n}`).join(", ") || "빈 DB"})` : "없음 → 새로 생성"}`);
    for (const r of pre.targets.records) console.log(`  배포 기록 ${path.basename(r.file)}: ${r.exists ? "있음 → 백업 후 재배포(G1 강제 옵션)" : "없음 → 새로 배포"}`);
    console.log(`  증빙 저장소: 파일 ${pre.targets.storageFiles}개 → 백업 후 보관 폴더로 이동`);
    console.log(`  seed: ${pre.seed ?? "(잘못된 값)"}`);
    console.log(pre.ok ? `\n모든 검사를 통과했습니다. 실행하려면 DEV_RESET_CONFIRM=localhost-31337 을 지정하세요.` : "\n검사 실패 항목을 해결하기 전에는 실행할 수 없습니다.");
    process.exit(pre.ok ? 0 : 1);
  }
  console.log("\n초기화 완료. 계정(비밀번호는 SEED_PASSWORD, 출력하지 않음):");
  for (const a of result.seed!.accounts) console.log(`  ${a.role.padEnd(8)} ${a.email.padEnd(24)} ${a.wallet} (Hardhat #${a.hardhatIndex})`);
  for (const w of result.seed!.workplaces) console.log(`  사업장 ${w.name} (업종 ${w.workCategoryCode}, ${w.owner})`);
  console.log(`검증: 시작 검사 ${result.verification!.checks}개 통과, 배포 결속 ${result.verification!.binding}, CareerSBT 결속 ${result.verification!.careerBinding}`);
  console.log("\nMetaMask: 체인이 새로 시작되었으므로 사용한 각 계정에서 설정 > 고급 > '활동 탭 데이터 지우기'를 실행하세요(이전 nonce·기록 제거).");
  console.log("Backend와 Frontend를 다시 시작하세요(Frontend는 새 CareerSBT 기록을 읽도록 다시 빌드·실행).");
  console.log(recoveryText(result.backups, result.retired));
} catch (e) {
  if (e instanceof ResetError) {
    console.error(`\n중단: 단계 "${e.step}"에서 실패 — ${e.message}`);
    console.error(recoveryText(e.backups, e.retired));
  } else console.error(`\n중단: ${(e as Error).message}`);
  process.exit(1);
}
