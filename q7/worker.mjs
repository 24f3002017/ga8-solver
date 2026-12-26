/**
 * GA8 Q7 — Merkle Vault Cloudflare Worker Template
 *
 * Routes:
 *   GET  /                         -> Service health
 *   GET  /attest?nonce=<n>         -> { proof } HMAC-SHA256(ATTEST_KEY, nonce)
 *   POST /reset  { run_id }        -> Clear leaves for one run_id
 *   POST /append { run_id, data }  -> { index, leaf_hash, root }
 *   GET  /proof?run_id=<id>&index=<i> -> { leaf_hash, root, audit_path }
 *
 * Bindings / secrets (set via wrangler):
 *   Durable Object : MERKLE_LOG  (class MerkleLog, SQLite-backed)
 *   Secret         : ATTEST_KEY  (npx wrangler secret put ATTEST_KEY)
 *
 * RFC 6962 §2.1 & §2.1.1 hashing (lowercase hex on the wire, raw 32-byte
 * hashes for internal nodes):
 *   empty root  = SHA-256("")
 *   leaf_hash   = SHA-256(0x00 || utf8(data))
 *   node        = SHA-256(0x01 || leftBytes || rightBytes)
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const SERVICE = "ga8-q7-merkle-vault";
const UTF8 = new TextEncoder();

const json = (data, status = 200) =>
  Response.json(data, { status, headers: CORS });

function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0) {
    throw new Error("invalid hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function sha256Bytes(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

async function leafHashBytes(data) {
  const payload = UTF8.encode(data);
  const buf = new Uint8Array(1 + payload.length);
  buf[0] = 0x00;
  buf.set(payload, 1);
  return sha256Bytes(buf);
}

export async function leafHashHex(data) {
  return toHex(await leafHashBytes(data));
}

async function nodeHashBytes(leftBytes, rightBytes) {
  const buf = new Uint8Array(1 + leftBytes.length + rightBytes.length);
  buf[0] = 0x01;
  buf.set(leftBytes, 1);
  buf.set(rightBytes, 1 + leftBytes.length);
  return sha256Bytes(buf);
}

// RFC 6962 §2.1: largest power of two strictly less than n.
export function split(n) {
  let k = 1;
  while ((k << 1) < n) k <<= 1;
  return k;
}

// Merkle Tree Hash over raw 32-byte leaf hashes.
async function mth(leaves) {
  const n = leaves.length;
  if (n === 0) return sha256Bytes(new Uint8Array(0));
  if (n === 1) return leaves[0];
  const k = split(n);
  const [left, right] = await Promise.all([
    mth(leaves.slice(0, k)),
    mth(leaves.slice(k)),
  ]);
  return nodeHashBytes(left, right);
}

export async function merkleRootHex(leafHashesHex) {
  return toHex(await mth(leafHashesHex.map(fromHex)));
}

// RFC 6962 §2.1.1 audit path, returned in leaf-to-root order.
async function auditPathBytes(leaves, m) {
  const n = leaves.length;
  if (n <= 1) return [];
  const k = split(n);
  if (m < k) {
    const leftPath = await auditPathBytes(leaves.slice(0, k), m);
    const rightRoot = await mth(leaves.slice(k));
    return [...leftPath, rightRoot];
  }
  const rightPath = await auditPathBytes(leaves.slice(k), m - k);
  const leftRoot = await mth(leaves.slice(0, k));
  return [...rightPath, leftRoot];
}

export async function auditPathHex(leafHashesHex, index) {
  const path = await auditPathBytes(leafHashesHex.map(fromHex), index);
  return path.map(toHex);
}

async function attestProof(nonce, key) {
  const keyBytes = UTF8.encode(key);
  const nonceBytes = UTF8.encode(nonce);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, nonceBytes);
  return toHex(new Uint8Array(signature));
}

async function handleAttest(request, env) {
  const url = new URL(request.url);
  const nonce = url.searchParams.get("nonce");
  if (nonce === null) {
    return json({ error: "nonce query parameter required" }, 400);
  }
  if (!env.ATTEST_KEY) {
    return json({ error: "ATTEST_KEY is not configured" }, 500);
  }
  const proof = await attestProof(nonce, String(env.ATTEST_KEY));
  return json({ proof });
}

async function readJson(request) {
  try {
    const text = await request.text();
    if (!text) return null;
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function doFetch(env, runId, path, init) {
  const id = env.MERKLE_LOG.idFromName(runId);
  const stub = env.MERKLE_LOG.get(id);
  return stub.fetch(new Request(`https://merkle-log.internal${path}`, init));
}

export class MerkleLog {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS leaves (idx INTEGER PRIMARY KEY, leaf_hash TEXT NOT NULL)"
    );
  }

  loadLeafHashes() {
    return this.sql
      .exec("SELECT leaf_hash FROM leaves ORDER BY idx ASC")
      .toArray()
      .map((row) => row.leaf_hash);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/reset") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed" }, 405);
      }
      this.sql.exec("DELETE FROM leaves");
      return json({ ok: true });
    }

    if (url.pathname === "/append") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed" }, 405);
      }
      const body = await readJson(request);
      if (!body || typeof body.data !== "string") {
        return json({ error: "data must be a string" }, 400);
      }
      const data = body.data;

      // Compute leaf_hash BEFORE reading MAX(idx).
      const leafHash = await leafHashHex(data);

      // SELECT + INSERT run synchronously with no await between them so
      // concurrent appends cannot pick the same index.
      const row = this.sql
        .exec("SELECT MAX(idx) AS max_idx FROM leaves")
        .one();
      const maxIdx =
        row && row.max_idx !== null && row.max_idx !== undefined
          ? Number(row.max_idx)
          : -1;
      const index = maxIdx + 1;
      this.sql.exec(
        "INSERT INTO leaves (idx, leaf_hash) VALUES (?, ?)",
        index,
        leafHash
      );

      const root = await merkleRootHex(this.loadLeafHashes());
      return json({ index, leaf_hash: leafHash, root });
    }

    if (url.pathname === "/proof") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }
      const rawIndex = url.searchParams.get("index");
      if (rawIndex === null || !/^\d+$/.test(rawIndex)) {
        return json({ error: "invalid index" }, 400);
      }
      const index = Number(rawIndex);
      const leafHashes = this.loadLeafHashes();
      if (!Number.isSafeInteger(index) || index >= leafHashes.length) {
        return json({ error: "index out of range" }, 400);
      }
      const [root, auditPath] = await Promise.all([
        merkleRootHex(leafHashes),
        auditPathHex(leafHashes, index),
      ]);
      return json({
        leaf_hash: leafHashes[index],
        root,
        audit_path: auditPath,
      });
    }

    return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (url.pathname === "/") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }
      return json({ ok: true, service: SERVICE });
    }

    if (url.pathname === "/attest") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }
      return handleAttest(request, env);
    }

    if (url.pathname === "/reset") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed" }, 405);
      }
      const body = await readJson(request);
      if (!body || typeof body.run_id !== "string" || body.run_id.length === 0) {
        return json({ error: "run_id must be a non-empty string" }, 400);
      }
      return doFetch(env, body.run_id, "/reset", { method: "POST" });
    }

    if (url.pathname === "/append") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed" }, 405);
      }
      const body = await readJson(request);
      if (
        !body ||
        typeof body.run_id !== "string" ||
        body.run_id.length === 0 ||
        typeof body.data !== "string"
      ) {
        return json(
          { error: "run_id must be a non-empty string and data must be a string" },
          400
        );
      }
      return doFetch(env, body.run_id, "/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: body.data }),
      });
    }

    if (url.pathname === "/proof") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }
      const runId = url.searchParams.get("run_id");
      if (!runId) {
        return json({ error: "run_id required" }, 400);
      }
      const rawIndex = url.searchParams.get("index");
      if (rawIndex === null || !/^\d+$/.test(rawIndex)) {
        return json({ error: "invalid index" }, 400);
      }
      return doFetch(
        env,
        runId,
        `/proof?index=${encodeURIComponent(rawIndex)}`,
        { method: "GET" }
      );
    }

    return json({ error: "not found" }, 404);
  },
};
