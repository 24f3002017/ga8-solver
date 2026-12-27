// Each run has its own SQLite Durable Object. A key belongs to the first
// account that used it, even if a later request changes the operation.
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};

function json(value, status = 200) {
  return Response.json(value, { headers, status });
}

function validId(value) {
  return typeof value === "string" && value.length > 0;
}

async function attest(nonce, key) {
  if (nonce === null) return json({ error: "Missing nonce" }, 400);
  if (!key) return json({ error: "Attestation unavailable" }, 503);
  const encode = new TextEncoder();
  const secret = await crypto.subtle.importKey(
    "raw", encode.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const bytes = await crypto.subtle.sign("HMAC", secret, encode.encode(nonce));
  const proof = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
  return json({ proof });
}

export class StateDO {
  constructor(ctx) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS operations (key TEXT PRIMARY KEY, account TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS balances (account TEXT PRIMARY KEY, amount INTEGER NOT NULL)");
  }

  async fetch(request) {
    if (request.method === "GET") {
      const rows = this.sql.exec("SELECT account, amount FROM balances").toArray();
      return json({ balances: Object.fromEntries(rows.map(row => [row.account, row.amount])) });
    }
    const { key, op } = await request.json();
    return this.storage.transactionSync(() => {
      const existing = this.sql.exec("SELECT account FROM operations WHERE key = ?", key).toArray()[0];
      const account = existing ? existing.account : op.account;
      const row = this.sql.exec("SELECT amount FROM balances WHERE account = ?", account).toArray()[0];
      const balance = row?.amount ?? 0;
      if (existing) return json({ applied: false, balance });
      const updated = balance + op.delta;
      if (!Number.isSafeInteger(updated)) return json({ error: "Balance outside safe integer range" }, 400);
      this.sql.exec("INSERT INTO operations VALUES (?, ?)", key, account);
      this.sql.exec("INSERT INTO balances VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET amount = excluded.amount",
        account, updated);
      return json({ applied: true, balance: updated });
    });
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    const methods = { "/apply": "POST", "/state": "GET", "/attest": "GET" };
    if (!Object.hasOwn(methods, url.pathname)) return json({ error: "Unknown route" }, 404);
    if (request.method !== methods[url.pathname]) return json({ error: "Method not allowed" }, 405);
    if (url.pathname === "/attest") return attest(url.searchParams.get("nonce"), env.ATTEST_KEY);

    let runId = url.searchParams.get("run_id");
    let body;
    if (url.pathname === "/apply") {
      const data = await request.json().catch(() => null);
      if (!validId(data?.key) || !validId(data?.op?.account) || !Number.isSafeInteger(data?.op?.delta)) {
        return json({ error: "Expected a key, account and integer delta" }, 400);
      }
      runId = data.run_id;
      body = JSON.stringify({ key: data.key, op: data.op });
    }
    if (!validId(runId)) return json({ error: "Missing run_id" }, 400);
    const stub = env.STATE.get(env.STATE.idFromName(runId));
    return stub.fetch(new Request("https://ledger.internal" + url.pathname, { method: request.method, body }));
  },
};
