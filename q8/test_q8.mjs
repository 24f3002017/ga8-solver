/**
 * GA8 Q8 local test suite.
 * Exhaustively plays all 5,040 4-distinct-digit Bulls & Cows secrets through
 * the real worker.mjs fetch handler.
 *
 * Usage: node q8/test_q8.mjs
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { TURN2_TABLE } from "./worker.mjs";

const BASE = "https://ga8-q8-codebreaker.example";
const req = (method, path, body) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

async function responseJson(res) {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function postGuess(env, history, spec, gameId = "test") {
  const payload = { game_id: gameId, history };
  if (spec !== undefined) payload.spec = spec;
  const res = await worker.fetch(req("POST", "/guess", payload), env);
  return { res, status: res.status, body: await responseJson(res) };
}

// Independent Bulls & Cows feedback for 4-distinct-digit secrets.
function feedback(guess, secret) {
  let bulls = 0;
  for (let i = 0; i < 4; i++) if (guess[i] === secret[i]) bulls++;
  let common = 0;
  for (const d of guess) if (secret.includes(d)) common++;
  return { bulls, cows: common - bulls };
}

// Independent feedback for arbitrary symbol arrays (multiset intersection).
function feedbackValues(guess, secret) {
  let bulls = 0;
  const counts = new Map();
  for (const d of secret) counts.set(d, (counts.get(d) || 0) + 1);
  for (let i = 0; i < guess.length; i++) {
    if (guess[i] === secret[i]) bulls++;
    const d = guess[i];
    const c = counts.get(d) || 0;
    if (c > 0) counts.set(d, c - 1);
  }
  let common = 0;
  const left = new Map();
  for (const d of secret) left.set(d, (left.get(d) || 0) + 1);
  for (const d of guess) {
    const c = left.get(d) || 0;
    if (c > 0) {
      left.set(d, c - 1);
      common++;
    }
  }
  return { bulls, cows: common - bulls };
}

function isPermutation4(guess) {
  return (
    Array.isArray(guess) &&
    guess.length === 4 &&
    guess.every((d) => Number.isInteger(d) && d >= 0 && d <= 9) &&
    new Set(guess).size === 4
  );
}

const results = [];
function ok(name, detail = "") {
  results.push(name);
  console.log(`ok - ${name}${detail ? ` (${detail})` : ""}`);
}

function makeEnv(attestKey = "test-attest-key") {
  const env = {};
  if (attestKey !== undefined) env.ATTEST_KEY = attestKey;
  return env;
}

async function testHealthCors() {
  const env = makeEnv();
  const res = await worker.fetch(req("GET", "/"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(res.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
  assert.equal(res.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  assert.deepEqual(await res.json(), { ok: true, service: "ga8-q8-codebreaker" });

  const opt = await worker.fetch(req("OPTIONS", "/guess"), env);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get("Access-Control-Allow-Origin"), "*");
  ok("health + CORS preflight");
}

async function testAttest() {
  const weirdKey = "not-hex-utf8-key-秘密-!@#";
  const env = makeEnv(weirdKey);
  for (const nonce of ["", "abc", "123", "nonce with spaces", "üñí"]) {
    const res = await worker.fetch(
      new Request(`${BASE}/attest?nonce=${encodeURIComponent(nonce)}`, { method: "GET" }),
      env
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    const body = await res.json();
    const expected = createHmac("sha256", Buffer.from(weirdKey, "utf8"))
      .update(Buffer.from(nonce, "utf8"))
      .digest("hex");
    assert.equal(body.proof, expected, `attest mismatch nonce=${JSON.stringify(nonce)}`);
  }

  // 64-hex-char key is still treated as UTF-8 text, never hex-decoded.
  const hexLikeKey = "0123456789abcdef".repeat(4);
  const envHex = makeEnv(hexLikeKey);
  const resHex = await worker.fetch(
    new Request(`${BASE}/attest?nonce=hex-key-check`, { method: "GET" }),
    envHex
  );
  assert.equal(resHex.status, 200);
  assert.equal(
    (await resHex.json()).proof,
    createHmac("sha256", Buffer.from(hexLikeKey, "utf8")).update("hex-key-check", "utf8").digest("hex")
  );

  const missingNonce = await worker.fetch(new Request(`${BASE}/attest`, { method: "GET" }), env);
  assert.equal(missingNonce.status, 400);

  const noKeyEnv = makeEnv(null);
  const noKey = await worker.fetch(
    new Request(`${BASE}/attest?nonce=abc`, { method: "GET" }),
    noKeyEnv
  );
  assert.equal(noKey.status, 500);

  const emptyKey = await worker.fetch(
    new Request(`${BASE}/attest?nonce=abc`, { method: "GET" }),
    makeEnv("")
  );
  assert.equal(emptyKey.status, 500);
  ok("/attest HMAC-SHA256 UTF-8", "empty nonce valid, missing nonce 400, unset key 500");
}

async function testTableShape() {
  assert.equal(Object.keys(TURN2_TABLE).length, 14);
  for (const [key, guess] of Object.entries(TURN2_TABLE)) {
    assert.match(key, /^\d,\d$/);
    assert.equal(isPermutation4(guess), true, `bad TURN2_TABLE guess for ${key}`);
  }
  const env = makeEnv();
  const first = await postGuess(env, []);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { guess: [0, 1, 2, 3] });
  ok("14-entry turn-2 table + empty-history first guess");
}

async function testErrors() {
  const env = makeEnv();

  // Contradictory history: two entries that cannot both be true.
  const contradiction = await postGuess(env, [
    { guess: [0, 1, 2, 3], bulls: 4, cows: 0 },
    { guess: [0, 1, 2, 3], bulls: 0, cows: 0 },
  ]);
  assert.equal(contradiction.status, 400);
  assert.match(contradiction.body.error, /contradictory/);

  // Impossible feedback for the default first guess (3 bulls + 1 cow impossible).
  const impossible = await postGuess(env, [{ guess: [0, 1, 2, 3], bulls: 3, cows: 1 }]);
  assert.equal(impossible.status, 400);
  assert.match(impossible.body.error, /contradictory/);

  // Malformed bodies / history.
  assert.equal((await worker.fetch(req("POST", "/guess", {}), { ...env, spec: undefined })).status, 200);
  const badHistory = await postGuess(env, [{ guess: [0, 1, 2], bulls: 0, cows: 0 }]);
  assert.equal(badHistory.status, 400);
  const badFeedback = await postGuess(env, [{ guess: [0, 1, 2, 3], bulls: -1, cows: 0 }]);
  assert.equal(badFeedback.status, 400);
  ok("contradictory / malformed history -> 400");
}

async function testAllSecrets() {
  const env = makeEnv();

  // Build all 5,040 4-distinct-digit secrets.
  const secrets = [];
  {
    const prefix = [];
    const used = new Array(10).fill(false);
    const rec = () => {
      if (prefix.length === 4) {
        secrets.push(prefix.slice());
        return;
      }
      for (let d = 0; d < 10; d++) {
        if (used[d]) continue;
        used[d] = true;
        prefix.push(d);
        rec();
        prefix.pop();
        used[d] = false;
      }
    };
    rec();
  }
  assert.equal(secrets.length, 5040);

  const dist = new Map();
  let solved = 0;
  let totalGuesses = 0;
  let minGuesses = Infinity;
  let maxGuesses = 0;
  let totalRequests = 0;
  let maxWallMs = 0;
  let maxCpuMs = 0;
  let totalWallMs = 0;
  let slowest = null;
  let unsolvedSample = null;
  const turnStats = new Map();

  for (let s = 0; s < secrets.length; s++) {
    const secret = secrets[s];
    const history = [];
    let guessCount = 0;
    let done = false;

    while (!done && guessCount < 12) {
      const turn = history.length + 1;
      const c0 = process.cpuUsage();
      const t0 = performance.now();
      const res = await worker.fetch(
        req("POST", "/guess", { game_id: `game-${s}`, history }),
        env
      );
      const wallMs = performance.now() - t0;
      const cpuDiff = process.cpuUsage(c0);
      const cpuMs = (cpuDiff.user + cpuDiff.system) / 1000;

      totalRequests++;
      totalWallMs += wallMs;
      if (wallMs > maxWallMs) maxWallMs = wallMs;
      if (cpuMs > maxCpuMs) maxCpuMs = cpuMs;
      if (!turnStats.has(turn)) {
        turnStats.set(turn, { count: 0, maxWallMs: 0, maxCpuMs: 0, sumWallMs: 0 });
      }
      const st = turnStats.get(turn);
      st.count++;
      st.sumWallMs += wallMs;
      if (wallMs > st.maxWallMs) st.maxWallMs = wallMs;
      if (cpuMs > st.maxCpuMs) st.maxCpuMs = cpuMs;
      if (!slowest || wallMs > slowest.wallMs) {
        slowest = { wallMs, cpuMs, turn, candidates: history.length, secret: secret.join("") };
      }

      const body = await responseJson(res);
      assert.equal(res.status, 200, `non-200 for secret ${secret.join("")}: ${JSON.stringify(body)}`);
      const guess = body.guess;
      assert.equal(isPermutation4(guess), true, `invalid guess ${JSON.stringify(guess)} for secret ${secret.join("")}`);

      guessCount++;
      if (guess[0] === secret[0] && guess[1] === secret[1] && guess[2] === secret[2] && guess[3] === secret[3]) {
        done = true;
        break;
      }
      const fb = feedback(guess, secret);
      history.push({ guess, bulls: fb.bulls, cows: fb.cows });
    }

    if (done) {
      solved++;
      totalGuesses += guessCount;
      if (guessCount < minGuesses) minGuesses = guessCount;
      if (guessCount > maxGuesses) maxGuesses = guessCount;
      dist.set(guessCount, (dist.get(guessCount) || 0) + 1);
      if (guessCount > 7) {
        unsolvedSample = secret.join("");
      }
    } else {
      unsolvedSample = secret.join("");
    }
  }

  console.log(`\nExhaustive 5040-secret results:`);
  console.log(`  solved: ${solved}/5040`);
  console.log(
    `  guesses min/avg/max: ${minGuesses} / ${(totalGuesses / solved).toFixed(3)} / ${maxGuesses}`
  );
  console.log(
    `  distribution: ${[...dist.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([g, c]) => `${g}:${c}`)
      .join("  ")}`
  );
  console.log(
    `  requests: ${totalRequests}, max wall/request: ${maxWallMs.toFixed(3)} ms, max CPU/request: ${maxCpuMs.toFixed(3)} ms, avg wall/request: ${(totalWallMs / totalRequests).toFixed(3)} ms`
  );
  console.log("  per-turn max single-request wall/CPU (ms):");
  for (const [turn, st] of [...turnStats.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(
      `    turn ${turn}: requests=${st.count} maxWall=${st.maxWallMs.toFixed(3)} maxCPU=${st.maxCpuMs.toFixed(3)} avgWall=${(st.sumWallMs / st.count).toFixed(3)}`
    );
  }
  console.log(
    `  slowest request: turn=${slowest.turn} wall=${slowest.wallMs.toFixed(3)} ms cpu=${slowest.cpuMs.toFixed(3)} ms secret=${slowest.secret}`
  );

  assert.equal(solved, 5040, "all 5040 secrets must be solved");
  assert.equal(maxGuesses <= 7, true, `maxGuesses=${maxGuesses} exceeds 7 (sample ${unsolvedSample})`);
  ok("exhaustive 5040/5040 solved", `min=${minGuesses} avg=${(totalGuesses / solved).toFixed(2)} max=${maxGuesses}`);
  ok("per-turn timing", `max wall=${maxWallMs.toFixed(2)}ms max CPU=${maxCpuMs.toFixed(2)}ms`);
}

async function testCustomFirstGuessAndSpecs() {
  const env = makeEnv();

  // Custom non-[0,1,2,3] turn-1 guess: start history from [0,1,2,4] vs secret 5072.
  const secret = [5, 0, 7, 2];
  const firstGuess = [0, 1, 2, 4];
  const fb0 = feedback(firstGuess, secret);
  let history = [{ guess: firstGuess, bulls: fb0.bulls, cows: fb0.cows }];
  let solved = false;
  let turns = 1;
  while (turns < 10) {
    const res = await postGuess(env, history);
    assert.equal(res.status, 200);
    const guess = res.body.guess;
    assert.equal(isPermutation4(guess), true);
    turns++;
    if (guess.join("") === secret.join("")) {
      solved = true;
      break;
    }
    const fb = feedback(guess, secret);
    history.push({ guess, bulls: fb.bulls, cows: fb.cows });
  }
  assert.equal(solved, true, "custom first-guess game not solved");
  // Must NOT have blindly returned [0,1,2,3] from empty history.
  assert.notDeepEqual(history[0].guess, [5, 0, 7, 2]);
  ok("custom non-[0,1,2,3] turn-1 guess", `solved in ${turns} total turns`);

  // Custom distinct spec { length: 3, symbols: [1,2,3,4], distinct: true }.
  {
    const spec = { length: 3, symbols: [1, 2, 3, 4], distinct: true };
    const target = [2, 4, 1];
    const hist = [];
    let solvedCustom = false;
    for (let turn = 0; turn < 10; turn++) {
      const res = await postGuess(env, hist, spec, "custom-distinct");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const guess = res.body.guess;
      assert.equal(Array.isArray(guess) && guess.length === 3, true);
      assert.equal(new Set(guess).size, 3);
      assert.equal(guess.every((d) => [1, 2, 3, 4].includes(d)), true);
      if (guess.join(",") === target.join(",")) {
        solvedCustom = true;
        break;
      }
      const fb = feedbackValues(guess, target);
      hist.push({ guess, bulls: fb.bulls, cows: fb.cows });
    }
    assert.equal(solvedCustom, true, "custom distinct spec not solved");
  }

  // Custom non-distinct spec { length: 2, symbols: [7,8], distinct: false }.
  {
    const spec = { length: 2, symbols: [7, 8], distinct: false };
    const target = [8, 8];
    const hist = [];
    let solvedNonDistinct = false;
    for (let turn = 0; turn < 10; turn++) {
      const res = await postGuess(env, hist, spec, "custom-nondistinct");
      assert.equal(res.status, 200);
      const guess = res.body.guess;
      assert.equal(Array.isArray(guess) && guess.length === 2, true);
      assert.equal(guess.every((d) => d === 7 || d === 8), true);
      if (guess.join(",") === target.join(",")) {
        solvedNonDistinct = true;
        break;
      }
      const fb = feedbackValues(guess, target);
      hist.push({ guess, bulls: fb.bulls, cows: fb.cows });
    }
    assert.equal(solvedNonDistinct, true, "custom non-distinct spec not solved");
  }
  ok("non-default specs", "distinct + non-distinct custom specs solved");
}

async function main() {
  await testHealthCors();
  await testAttest();
  await testTableShape();
  await testErrors();
  await testAllSecrets();
  await testCustomFirstGuessAndSpecs();
  console.log(`\nQ8 TESTS PASSED (${results.length} groups)`);
}

main().catch((err) => {
  console.error("Q8 TESTS FAILED:", err);
  process.exit(1);
});
