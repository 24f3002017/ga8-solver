import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { StateDO } from "./worker.js";

const runs = new Map();
const env = {
  ATTEST_KEY: "local-test",
  STATE: {
    idFromName: name => name,
    get(name) {
      if (!runs.has(name)) {
        const db = new DatabaseSync(":memory:");
        const storage = {
          sql: { exec(query, ...args) {
            const rows = db.prepare(query).all(...args);
            return { toArray: () => rows };
          } },
          transactionSync(fn) {
            db.exec("BEGIN");
            try {
              const value = fn();
              db.exec("COMMIT");
              return value;
            } catch (err) {
              db.exec("ROLLBACK");
              throw err;
            }
          },
        };
        runs.set(name, { storage, object: new StateDO({ storage }) });
      }
      return runs.get(name).object;
    },
  },
};

async function call(path, body, status = 200) {
  const req = new Request("https://test.invalid" + path, body === undefined ? {} : {
    method: "POST", body: JSON.stringify(body),
  });
  const response = await worker.fetch(req, env);
  assert.equal(response.status, status);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  return response.json();
}
const apply = (key, account, delta, run_id = "r") => call("/apply", { run_id, key, op: { account, delta } });
assert.deepEqual(await call("/state?run_id=empty"), { balances: {} });
assert.deepEqual(await apply("k", "A", 12), { applied: true, balance: 12 });
assert.deepEqual(await apply("k", "A", 12), { applied: false, balance: 12 });
assert.deepEqual(await apply("m", "A", -7), { applied: true, balance: 5 });
runs.get("r").object = new StateDO(runs.get("r"));
assert.deepEqual(await apply("k", "B", 900), { applied: false, balance: 5 });
assert.deepEqual(await apply("k", "B", 4, "second"), { applied: true, balance: 4 });
assert.deepEqual(await call("/state?run_id=r"), { balances: { A: 5 } });
const repeated = await Promise.all(Array.from({ length: 20 }, () => apply("race", "B", 3)));
assert.equal(repeated.filter(result => result.applied).length, 1);
assert.deepEqual(await call("/state?run_id=r"), { balances: { A: 5, B: 3 } });
assert.deepEqual(await call("/attest?nonce=%CE%94"), {
  proof: createHmac("sha256", env.ATTEST_KEY).update("Δ").digest("hex"),
});
await call("/state", undefined, 400);
await call("/apply", {}, 400);
await call("/attest", undefined, 400);
await call("/apply", undefined, 405);
await call("/apply", { run_id: "r", key: "bad", op: { account: "A", delta: 1.5 } }, 400);
assert.equal((await worker.fetch(new Request("https://test.invalid/apply", { method: "OPTIONS" }), env)).status, 204);
console.log("Q6 ledger tests passed.");
