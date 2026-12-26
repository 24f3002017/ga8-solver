/**
 * GA8 Q7 local test suite.
 * Runs the real worker.mjs fetch handler + MerkleLog Durable Object against a
 * mock SQLite adapter and Node's real crypto.subtle / crypto.createHmac.
 *
 * Usage: node q7/test_q7.mjs
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import worker, {
  MerkleLog,
  leafHashHex,
  merkleRootHex,
  auditPathHex,
} from "./worker.mjs";

const EMPTY_ROOT =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// ---------------------------------------------------------------------------
// Independent RFC 6962 reference helpers (Node crypto, not worker helpers)
// ---------------------------------------------------------------------------
const sha256 = (buf) => createHash("sha256").update(buf).digest();

function refLeafHash(data) {
  return sha256(Buffer.concat([Buffer.from([0x00]), Buffer.from(data, "utf8")]));
}

function refNodeHash(left, right) {
  return sha256(Buffer.concat([Buffer.from([0x01]), left, right]));
}

function refSplit(n) {
  let k = 1;
  while ((k << 1) < n) k <<= 1;
  return k;
}

function refMth(leaves) {
  const n = leaves.length;
  if (n === 0) return sha256(Buffer.alloc(0));
  if (n === 1) return leaves[0];
  const k = refSplit(n);
  return refNodeHash(refMth(leaves.slice(0, k)), refMth(leaves.slice(k)));
}

// RFC 6962 §2.1.3.2 audit path verification.
function verifyAuditPath(leafHex, auditPathHex, index, treeSize, rootHex) {
  let fn = index;
  let sn = treeSize - 1;
  let r = Buffer.from(leafHex, "hex");
  const root = Buffer.from(rootHex, "hex");
  if (auditPathHex.length === 0) {
    return treeSize === 1 && r.equals(root);
  }
  for (const phex of auditPathHex) {
    if (sn === 0) return false;
    const p = Buffer.from(phex, "hex");
    if ((fn & 1) === 1 || fn === sn) {
      r = refNodeHash(p, r);
      while ((fn & 1) === 0 && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else {
      r = refNodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && r.equals(root);
}

// ---------------------------------------------------------------------------
// Mock SQLite storage adapter (only the statements worker.mjs uses)
// ---------------------------------------------------------------------------
function cursor(rows) {
  return {
    one: () => (rows.length ? rows[0] : null),
    toArray: () => rows.slice(),
    [Symbol.iterator]: function* () {
      yield* rows;
    },
    get length() {
      return rows.length;
    },
  };
}

class MockSqlite {
  constructor() {
    this.rows = [];
  }

  exec(query, ...params) {
    const q = String(query).replace(/\s+/g, " ").trim();
    if (/^CREATE TABLE IF NOT EXISTS leaves \(idx INTEGER PRIMARY KEY, leaf_hash TEXT NOT NULL\)$/i.test(q)) {
      return cursor([]);
    }
    if (/^SELECT MAX\(idx\) AS max_idx FROM leaves$/i.test(q)) {
      const maxIdx = this.rows.length
        ? Math.max(...this.rows.map((r) => r.idx))
        : null;
      return cursor([{ max_idx: maxIdx }]);
    }
    if (/^INSERT INTO leaves \(idx, leaf_hash\) VALUES \(\?, \?\)$/i.test(q)) {
      const [idx, leafHash] = params;
      if (this.rows.some((r) => r.idx === idx)) {
        throw new Error(`UNIQUE constraint failed: leaves.idx=${idx}`);
      }
      this.rows.push({ idx, leaf_hash: leafHash });
      this.rows.sort((a, b) => a.idx - b.idx);
      return cursor([]);
    }
    if (/^SELECT leaf_hash FROM leaves ORDER BY idx ASC$/i.test(q)) {
      return cursor(this.rows.map((r) => ({ leaf_hash: r.leaf_hash })));
    }
    if (/^DELETE FROM leaves$/i.test(q)) {
      this.rows = [];
      return cursor([]);
    }
    throw new Error(`MockSqlite: unsupported SQL: ${q}`);
  }
}

function makeEnv(attestKey) {
  const instances = new Map();
  const env = {};
  if (attestKey !== undefined) env.ATTEST_KEY = attestKey;
  env.MERKLE_LOG = {
    idFromName(runId) {
      return String(runId);
    },
    get(id) {
      if (!instances.has(id)) {
        const sql = new MockSqlite();
        const ctx = { storage: { sql } };
        instances.set(id, new MerkleLog(ctx, env));
      }
      return {
        fetch: (request) => instances.get(id).fetch(request),
      };
    },
  };
  return env;
}

const req = (method, path, body) =>
  new Request(`https://ga8-q7-merkle-vault.example${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

async function readJsonResponse(res) {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function append(env, runId, data) {
  const res = await worker.fetch(req("POST", "/append", { run_id: runId, data }), env);
  const body = await readJsonResponse(res);
  return { res, status: res.status, body };
}

async function proof(env, runId, indexValue) {
  const query = new URLSearchParams();
  if (runId !== undefined && runId !== null) query.set("run_id", runId);
  if (indexValue !== undefined && indexValue !== null) query.set("index", String(indexValue));
  const res = await worker.fetch(
    new Request(`https://ga8-q7-merkle-vault.example/proof?${query.toString()}`, { method: "GET" }),
    env
  );
  const body = await readJsonResponse(res);
  return { res, status: res.status, body };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
const results = [];
function ok(name, detail = "") {
  results.push(name);
  console.log(`ok - ${name}${detail ? ` (${detail})` : ""}`);
}

async function testServiceAndCors() {
  const env = makeEnv("test-key");
  const rootRes = await worker.fetch(req("GET", "/"), env);
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(rootRes.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
  assert.equal(rootRes.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  assert.deepEqual(await rootRes.json(), { ok: true, service: "ga8-q7-merkle-vault" });

  const optRes = await worker.fetch(req("OPTIONS", "/append"), env);
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), "*");
  ok("health + CORS preflight");
}

async function testEmptyRoot() {
  const root = await merkleRootHex([]);
  assert.equal(root, EMPTY_ROOT);
  assert.equal(Buffer.from(EMPTY_ROOT, "hex").length, 32);
  ok("empty root = SHA-256(\"\")", root);
}

async function testRfc6962SevenLeafPathOrder() {
  const env = makeEnv("test-key");
  const runId = "rfc-7-leaf";
  const data = ["leaf-0", "leaf-1", "leaf-2", "leaf-3", "leaf-4", "leaf-5", "leaf-6"];
  const leafHexes = [];
  let lastRoot = "";
  for (const item of data) {
    const { status, body } = await append(env, runId, item);
    assert.equal(status, 200);
    const refLeaf = refLeafHash(item).toString("hex");
    assert.equal(body.index, leafHexes.length);
    assert.equal(body.leaf_hash, refLeaf);
    leafHexes.push(body.leaf_hash);
    lastRoot = body.root;
  }

  const refLeaves = data.map((d) => refLeafHash(d));
  const refRootHex = refMth(refLeaves).toString("hex");
  assert.equal(lastRoot, refRootHex);

  // RFC 6962 §2.1.3 example: audit path for leaf 0 in a 7-leaf tree is
  // [D[1], MTH(D[2..4]), MTH(D[4..7])] in leaf-to-root order.
  const p0 = await proof(env, runId, 0);
  assert.equal(p0.status, 200);
  const expectedPath0 = [
    refLeaves[1].toString("hex"),
    refMth(refLeaves.slice(2, 4)).toString("hex"),
    refMth(refLeaves.slice(4, 7)).toString("hex"),
  ];
  assert.deepEqual(p0.body.audit_path, expectedPath0);
  assert.equal(p0.body.root, refRootHex);
  assert.equal(p0.body.leaf_hash, leafHexes[0]);

  // All 7 leaves: independent RFC 6962 verifier + audit path API.
  for (let i = 0; i < 7; i++) {
    const p = await proof(env, runId, i);
    assert.equal(p.status, 200);
    assert.equal(p.body.root, refRootHex);
    assert.equal(p.body.leaf_hash, leafHexes[i]);
    assert.equal(
      verifyAuditPath(p.body.leaf_hash, p.body.audit_path, i, 7, p.body.root),
      true,
      `7-leaf proof failed for leaf ${i}`
    );
  }
  ok("RFC 6962 7-leaf audit path order + verifier");
}

async function testRandomLogSizes() {
  const sizes = [1, 2, 3, 4, 5, 7, 8, 9, 16, 33];
  let verifiedProofs = 0;
  for (const size of sizes) {
    const env = makeEnv("test-key");
    const runId = `random-${size}`;
    const data = [];
    const leafHexes = [];
    for (let i = 0; i < size; i++) {
      const item = randomBytes(1 + (i % 23)).toString("base64url");
      data.push(item);
      const { status, body } = await append(env, runId, item);
      assert.equal(status, 200);
      assert.equal(body.index, i);
      assert.equal(body.leaf_hash, refLeafHash(item).toString("hex"));
      leafHexes.push(body.leaf_hash);

      const refRoot = refMth(data.map((d) => refLeafHash(d))).toString("hex");
      assert.equal(body.root, refRoot, `root mismatch size=${size} i=${i}`);

      // Early-leaf proofs after later appends: verify leaf 0 (and a few
      // others) against the current larger tree after every append.
      for (const idx of new Set([0, Math.floor(i / 2), i])) {
        const p = await proof(env, runId, idx);
        assert.equal(p.status, 200);
        assert.equal(p.body.root, refRoot);
        assert.equal(
          verifyAuditPath(p.body.leaf_hash, p.body.audit_path, idx, i + 1, p.body.root),
          true,
          `early proof failed size=${size} appended=${i} leaf=${idx}`
        );
        verifiedProofs++;
      }
    }

    const refRoot = refMth(data.map((d) => refLeafHash(d))).toString("hex");
    for (let i = 0; i < size; i++) {
      const p = await proof(env, runId, i);
      assert.equal(p.status, 200);
      assert.equal(p.body.leaf_hash, leafHexes[i]);
      assert.equal(p.body.root, refRoot);
      assert.equal(
        verifyAuditPath(p.body.leaf_hash, p.body.audit_path, i, size, refRoot),
        true,
        `final proof failed size=${size} leaf=${i}`
      );
      verifiedProofs++;
    }

    // Cross-check exported helpers against independent reference.
    assert.deepEqual(await auditPathHex(leafHexes, size - 1), (await proof(env, runId, size - 1)).body.audit_path);
    assert.equal(await merkleRootHex(leafHexes), refRoot);
    assert.equal(await leafHashHex(data[0]), leafHexes[0]);
  }
  ok("random logs sizes 1,2,3,4,5,7,8,9,16,33", `${verifiedProofs} proofs verified`);
}

async function testProofErrors() {
  const env = makeEnv("test-key");
  const runId = "err-run";
  await append(env, runId, "a");
  await append(env, runId, "b");
  await append(env, runId, "c");
  const size = 3;

  // index === size, index > size, -1, "abc", missing run_id, missing index
  for (const [label, indexVal, errorRe] of [
    ["index === size", size, /index out of range/],
    ["index > size", size + 5, /index out of range/],
    ["index -1", "-1", /invalid index/],
    ["index abc", "abc", /invalid index/],
    ["index 1.5", "1.5", /invalid index/],
    ["missing index", null, /invalid index/],
  ]) {
    const p = await proof(env, runId, indexVal);
    assert.equal(p.status, 400, `${label} expected 400 got ${p.status}`);
    assert.match(p.body.error, errorRe, `${label} error message`);
  }

  const missingRunId = await proof(env, null, 0);
  assert.equal(missingRunId.status, 400);
  assert.match(missingRunId.body.error, /run_id/);

  const emptyRunId = await proof(env, "", 0);
  assert.equal(emptyRunId.status, 400);

  const missingRunQuery = await worker.fetch(
    new Request("https://ga8-q7-merkle-vault.example/proof?index=0", { method: "GET" }),
    env
  );
  assert.equal(missingRunQuery.status, 400);
  ok("/proof 400 errors", "size, >size, -1, abc, missing run_id");
}

async function testResetIsolation() {
  const env = makeEnv("test-key");
  const runA = "reset-a";
  const runB = "reset-b";
  for (const d of ["a0", "a1", "a2"]) await append(env, runA, d);
  for (const d of ["b0", "b1"]) await append(env, runB, d);
  const beforeProofA = await proof(env, runA, 0);
  const beforeProofB = await proof(env, runB, 0);
  assert.equal(beforeProofA.status, 200);
  assert.equal(beforeProofB.status, 200);
  const rootB = beforeProofB.body.root;

  const resetRes = await worker.fetch(req("POST", "/reset", { run_id: runA }), env);
  assert.equal(resetRes.status, 200);
  assert.deepEqual(await resetRes.json(), { ok: true });

  // run A cleared; run B untouched.
  assert.equal((await proof(env, runA, 0)).status, 400);
  const afterProofB = await proof(env, runB, 0);
  assert.equal(afterProofB.status, 200);
  assert.equal(afterProofB.body.root, rootB);
  assert.equal(afterProofB.body.leaf_hash, beforeProofB.body.leaf_hash);

  // Next append to run A starts at index 0 again.
  const appended = await append(env, runA, "fresh");
  assert.equal(appended.status, 200);
  assert.equal(appended.body.index, 0);
  assert.equal(appended.body.leaf_hash, refLeafHash("fresh").toString("hex"));

  // Append to run B continues at index 2.
  const appendedB = await append(env, runB, "b2");
  assert.equal(appendedB.status, 200);
  assert.equal(appendedB.body.index, 2);

  // Invalid reset payloads -> 400.
  assert.equal((await worker.fetch(req("POST", "/reset", {}), env)).status, 400);
  assert.equal((await worker.fetch(req("POST", "/reset", { run_id: "" }), env)).status, 400);
  ok("/reset isolation", "one run_id cleared, another intact");
}

async function testAttest() {
  const weirdKey = "not-hex-utf8-key-秘密-!@#";
  const env = makeEnv(weirdKey);
  for (const nonce of ["", "abc", "123", "nonce with spaces", "üñí"]) {
    const res = await worker.fetch(
      new Request(
        `https://ga8-q7-merkle-vault.example/attest?nonce=${encodeURIComponent(nonce)}`,
        { method: "GET" }
      ),
      env
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    const body = await res.json();
    const expected = createHmac("sha256", Buffer.from(weirdKey, "utf8"))
      .update(Buffer.from(nonce, "utf8"))
      .digest("hex");
    assert.equal(body.proof, expected, `attest mismatch for nonce=${JSON.stringify(nonce)}`);
  }

  // A 64-hex-character ATTEST_KEY must be treated as UTF-8 text, NOT hex-decoded.
  const hexLikeKey = "0123456789abcdef".repeat(4);
  const envHex = makeEnv(hexLikeKey);
  const nonce = "hex-key-check";
  const resHex = await worker.fetch(
    new Request(
      `https://ga8-q7-merkle-vault.example/attest?nonce=${encodeURIComponent(nonce)}`,
      { method: "GET" }
    ),
    envHex
  );
  assert.equal(resHex.status, 200);
  assert.equal(
    (await resHex.json()).proof,
    createHmac("sha256", Buffer.from(hexLikeKey, "utf8")).update(nonce, "utf8").digest("hex")
  );

  // Missing nonce query param -> 400.
  const missingNonce = await worker.fetch(
    new Request("https://ga8-q7-merkle-vault.example/attest", { method: "GET" }),
    env
  );
  assert.equal(missingNonce.status, 400);

  // Unset ATTEST_KEY -> 500.
  const envNoKey = makeEnv(undefined);
  const noKeyRes = await worker.fetch(
    new Request("https://ga8-q7-merkle-vault.example/attest?nonce=abc", { method: "GET" }),
    envNoKey
  );
  assert.equal(noKeyRes.status, 500);

  const emptyKeyEnv = makeEnv("");
  const emptyKeyRes = await worker.fetch(
    new Request("https://ga8-q7-merkle-vault.example/attest?nonce=abc", { method: "GET" }),
    emptyKeyEnv
  );
  assert.equal(emptyKeyRes.status, 500);
  ok("/attest HMAC-SHA256 UTF-8", "includes empty nonce, hex-like key, 400/500 errors");
}

async function testConcurrentAppends() {
  const env = makeEnv("test-key");
  const runId = "concurrent";
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => {
      const data = `concurrent-${i}`;
      return append(env, runId, data).then((r) => ({ ...r, data }));
    })
  );
  for (const r of results) assert.equal(r.status, 200);
  const indices = results.map((r) => r.body.index).sort((a, b) => a - b);
  assert.deepEqual(indices, Array.from({ length: 12 }, (_, i) => i));

  // Promise scheduling may resolve crypto.subtle digests out of input order,
  // so map each returned index to its actual leaf hash before checking the root.
  const leafHashes = new Array(12);
  for (const r of results) {
    const leafHex = refLeafHash(r.data).toString("hex");
    assert.equal(r.body.leaf_hash, leafHex);
    leafHashes[r.body.index] = refLeafHash(r.data);
  }
  assert.ok(leafHashes.every(Boolean));
  const expectedRoot = refMth(leafHashes).toString("hex");

  // Every index must resolve to the leaf that was appended for it and verify
  // against the same complete tree root.
  for (let i = 0; i < 12; i++) {
    const p = await proof(env, runId, i);
    assert.equal(p.status, 200);
    assert.equal(p.body.leaf_hash, leafHashes[i].toString("hex"));
    assert.equal(p.body.root, expectedRoot);
    assert.ok(
      verifyAuditPath(p.body.leaf_hash, p.body.audit_path, i, 12, expectedRoot),
      `proof failed for concurrent index ${i}`
    );
  }
  ok("concurrent appends get unique indices", "12 parallel appends -> 0..11 with verified proofs");
}

async function main() {
  await testServiceAndCors();
  await testEmptyRoot();
  await testRfc6962SevenLeafPathOrder();
  await testRandomLogSizes();
  await testProofErrors();
  await testResetIsolation();
  await testAttest();
  await testConcurrentAppends();
  console.log(`\nQ7 TESTS PASSED (${results.length} groups)`);
}

main().catch((err) => {
  console.error("Q7 TESTS FAILED:", err);
  process.exit(1);
});
