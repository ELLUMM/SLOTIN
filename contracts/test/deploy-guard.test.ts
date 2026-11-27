import { expect } from "chai";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { guardExistingRecord } from "../scripts/lib/deployment.js";

// Deployment guard (DECISIONS.md §11, revised 2026-11-27) on temporary files only (never deployments/).
describe("deploy guard: never deploys over an existing record without DEPLOY_FORCE; force still needs a working check and backup", function () {
  async function tmp() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "slotin-deploy-guard-"));
    return { dir, file: path.join(dir, "localhost.json"), archiveDir: path.join(dir, "archive") };
  }
  const record = JSON.stringify({ recordVersion: 2, chainId: 31337, network: "localhost" });
  async function refused(p: Parameters<typeof guardExistingRecord>[0]) {
    try {
      await guardExistingRecord(p);
    } catch (e) {
      return (e as Error).message;
    }
    return null;
  }

  it("no record: proceeds", async function () {
    const t = await tmp();
    expect(await guardExistingRecord({ file: t.file, force: false, isValid: async () => true, archiveDir: t.archiveDir })).to.deep.equal({ action: "none" });
  });

  it("without DEPLOY_FORCE every existing record stops the deployment (valid / mismatch / unreadable); nothing is changed", async function () {
    for (const [content, isValid, why] of [
      [record, async () => true, /matches a live deployment/],
      [record, async () => false, /does not match this chain/],
      ["{not json", async () => true, /cannot be read/],
    ] as const) {
      const t = await tmp();
      await writeFile(t.file, content);
      expect(await refused({ file: t.file, force: false, isValid, archiveDir: t.archiveDir })).to.match(why);
      expect(await readFile(t.file, "utf8")).to.equal(content);
      expect(await readdir(t.dir)).to.deep.equal(["localhost.json"]);
    }
  });

  it("a failed check (RPC error) stops the deployment even with DEPLOY_FORCE", async function () {
    const t = await tmp();
    await writeFile(t.file, record);
    expect(await refused({ file: t.file, force: true, isValid: async () => Promise.reject(new Error("connect ECONNREFUSED")), archiveDir: t.archiveDir })).to.match(/Could not check .*also with DEPLOY_FORCE=1/);
    expect(await readdir(t.dir)).to.deep.equal(["localhost.json"]);
  });

  it("with DEPLOY_FORCE the record is archived first and the copy verified (name says what it was)", async function () {
    for (const [content, isValid, state] of [
      [record, async () => true, "valid"],
      [record, async () => false, "mismatch"],
      ["{not json", async () => true, "unreadable"],
    ] as const) {
      const t = await tmp();
      await writeFile(t.file, content);
      const r = await guardExistingRecord({ file: t.file, force: true, isValid, archiveDir: t.archiveDir, now: new Date("2026-11-27T10:00:00.123Z") });
      expect([r.action, r.state]).to.deep.equal(["archived", state]);
      expect(path.basename(r.archive!)).to.equal(`localhost-20261127T100000Z-before-redeploy-${state}.json`);
      expect(await readFile(r.archive!, "utf8")).to.equal(content);
    }
  });
});
