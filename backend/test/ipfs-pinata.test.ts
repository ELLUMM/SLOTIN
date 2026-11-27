/**
 * Pinata adapter against a mocked fetch (no network, no key): what is sent (neutral name, no metadata,
 * ciphertext bytes only, JWT only to Pinata's API), CID verification, reads and unpinning. The real service
 * is checked by `npm run ipfs:check` once a key is configured.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { cidV1Raw, PinataCidStore } from "../src/storage/ipfs.ts";
import { EnvError, loadEnv } from "../src/config/env.ts";

const JWT = `test-jwt-${randomBytes(16).toString("hex")}`; // generated at run time
const GW = "https://example-gateway.mypinata.cloud";

interface Call { url: string; method: string; headers: Record<string, string>; body?: FormData }

function mock(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL, init: RequestInit = {}) => {
    const c: Call = { url: String(input), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body: init.body as FormData | undefined };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, f };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const store = (f: typeof fetch) => new PinataCidStore({ jwt: JWT, gateway: GW + "/", fetch: f, sleep: async () => {} });

describe("IPFS: Pinata adapter (mocked HTTP)", () => {
  it("upload: public network, neutral name, octet-stream, no keyvalues / group; raw-block CID is accepted without reading back", async () => {
    const bytes = new Uint8Array(randomBytes(300));
    const m = mock(() => json({ data: { id: "file-1", cid: cidV1Raw(bytes) } }));
    const cid = await store(m.f).put(bytes);
    assert.equal(cid, cidV1Raw(bytes));
    assert.equal(m.calls.length, 1);
    const c = m.calls[0];
    assert.equal(c.url, "https://uploads.pinata.cloud/v3/files");
    assert.equal(c.method, "POST");
    assert.equal(c.headers.Authorization, `Bearer ${JWT}`);
    const form = c.body!;
    assert.deepEqual([...form.keys()].sort(), ["file", "name", "network"]);
    assert.equal(form.get("network"), "public");
    assert.equal(form.get("name"), "slotin-object.bin");
    const file = form.get("file") as File;
    assert.equal(file.name, "slotin-object.bin");
    assert.equal(file.type, "application/octet-stream");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  });

  it("a chunked (non-raw) CID is used only after the gateway returns the same bytes; otherwise the upload is deleted", async () => {
    const bytes = new Uint8Array(randomBytes(2000));
    const cid = "bafybei" + "a".repeat(52);
    let served: Uint8Array | null = null;
    const m = mock((c) => {
      if (c.url.startsWith("https://uploads.pinata.cloud")) return json({ data: { id: "file-2", cid } });
      if (c.url === `${GW}/ipfs/${cid}`) return served === null ? new Response("", { status: 404 }) : new Response(served);
      if (c.method === "DELETE") return json({ data: null });
      return new Response("", { status: 500 });
    });
    served = bytes;
    assert.equal(await store(m.f).put(bytes), cid);
    assert.equal(m.calls.filter((c) => c.url.startsWith(GW)).every((c) => c.headers.Authorization === undefined), true); // the JWT never goes to the gateway

    served = new Uint8Array(randomBytes(2000)); // different content
    await assert.rejects(store(m.f).put(bytes), /could not be verified/);
    assert.ok(m.calls.some((c) => c.method === "DELETE" && c.url === "https://api.pinata.cloud/v3/files/public/file-2"));

    served = null; // never readable
    const n = m.calls.length;
    await assert.rejects(store(m.f).put(bytes), /could not be verified/);
    assert.equal(m.calls.slice(n).filter((c) => c.url.startsWith(GW)).length, 5);
  });

  it("read through the gateway (404 -> null, oversized refused, bad CID not requested); unpin deletes every file with the CID", async () => {
    const m = mock((c) => {
      if (c.url.endsWith("/ipfs/bafkreimissing" + "a".repeat(40))) return new Response("", { status: 404 });
      if (c.url.includes("/ipfs/bafkreibig")) return new Response(new Uint8Array(32), { headers: { "content-length": String(50 * 1024 * 1024) } });
      if (c.url.startsWith("https://api.pinata.cloud/v3/files/public?cid=")) {
        const cid = new URL(c.url).searchParams.get("cid");
        return json({ data: { files: [{ id: "a", cid }, { id: "b", cid }, { id: "c", cid: "bafkreiother" + "a".repeat(40) }] } });
      }
      if (c.method === "DELETE") return json({ data: null });
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const s = store(m.f);
    assert.equal(await s.get("bafkreimissing" + "a".repeat(40)), null);
    await assert.rejects(s.get("bafkreibig" + "a".repeat(40)), /too large/);
    assert.equal(await s.get("../etc/passwd"), null);
    assert.ok(!m.calls.some((c) => c.url.includes("passwd")));
    assert.deepEqual(await s.get("bafkreiok" + "a".repeat(40)), new Uint8Array([1, 2, 3]));
    const cid = "bafkreiunpin" + "a".repeat(40);
    await s.unpin(cid);
    const deleted = m.calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").at(-1));
    assert.deepEqual(deleted, ["a", "b"]);
  });

  it("errors never contain the JWT", async () => {
    const m = mock(() => new Response(`invalid token ${JWT}`, { status: 401 }));
    await assert.rejects(store(m.f).put(new Uint8Array(10)), (e: Error) => !e.message.includes(JWT) && /HTTP 401/.test(e.message));
    await assert.rejects(store(m.f).unpin("bafkrei" + "a".repeat(52)), (e: Error) => !e.message.includes(JWT));
  });

  it("configuration: pinata needs the JWT and an https dedicated gateway; the JWT is refused with the memory store", () => {
    const base = { CHAIN_NETWORK: "localhost", RPC_URL: "http://127.0.0.1:8545", DEPLOYMENT_FILE: "x.json", DATABASE_URL: "file:./data/local.db", RELAYER_ACCOUNT_INDEX: "19", JWT_SECRET: randomBytes(32).toString("hex"), APP_ORIGIN: "http://localhost:5173" };
    const problems = (src: Record<string, string>) => {
      try {
        loadEnv(src);
        return "";
      } catch (e) {
        assert.ok(e instanceof EnvError);
        return e.problems.join("\n");
      }
    };
    assert.match(problems({ ...base, IPFS_STORE: "pinata" }), /PINATA_JWT[\s\S]*IPFS_GATEWAY_URL|IPFS_GATEWAY_URL[\s\S]*PINATA_JWT/);
    assert.match(problems({ ...base, IPFS_STORE: "pinata", PINATA_JWT: JWT, IPFS_GATEWAY_URL: "http://insecure.example" }), /IPFS_GATEWAY_URL/);
    assert.match(problems({ ...base, PINATA_JWT: JWT }), /only used with IPFS_STORE=pinata/);
    assert.match(problems({ ...base, IPFS_PUBLIC_GATEWAYS: "https://ipfs.io/ipfs" }), /IPFS_PUBLIC_GATEWAYS/);
    const env = loadEnv({ ...base, IPFS_STORE: "pinata", PINATA_JWT: JWT, IPFS_GATEWAY_URL: GW });
    assert.equal(env.career.ipfsStore, "pinata");
    assert.deepEqual(env.career.publicGateways, ["https://ipfs.io", "https://dweb.link"]);
  });
});
