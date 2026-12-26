/**
 * GA8 Q8 — Generate the 14-entry optimal turn-2 lookup table.
 *
 * Covers the 14 reachable Bulls & Cows feedback pairs after the default first
 * guess [0, 1, 2, 3] against a 4-distinct-digit secret from 0..9.
 * The table keys are `${bulls},${cows}` and values are the optimal second
 * guess (minimax: smallest worst-case bucket, tie-broken by lowest expected
 * remaining size, preferring a guess that is still a candidate).
 *
 * Usage:
 *   node q8/gen_table.mjs
 */

const FIRST_GUESS = [0, 1, 2, 3];

// Build all 5,040 4-distinct-digit permutations.
const PERMS = [];
const MASKS = [];
function buildPerms(prefix, usedMask) {
  if (prefix.length === 4) {
    PERMS.push(prefix.slice());
    MASKS.push(usedMask);
    return;
  }
  for (let d = 0; d < 10; d++) {
    if (usedMask & (1 << d)) continue;
    prefix.push(d);
    buildPerms(prefix, usedMask | (1 << d));
    prefix.pop();
  }
}
buildPerms([], 0);
if (PERMS.length !== 5040) throw new Error(`expected 5040 permutations, got ${PERMS.length}`);

const POPCOUNT = new Uint8Array(1024);
for (let i = 1; i < 1024; i++) POPCOUNT[i] = POPCOUNT[i >> 1] + (i & 1);

function feedbackIdx(gIdx, sIdx) {
  const g = PERMS[gIdx];
  const s = PERMS[sIdx];
  const bulls =
    (g[0] === s[0]) + (g[1] === s[1]) + (g[2] === s[2]) + (g[3] === s[3]);
  return bulls * 5 + (POPCOUNT[MASKS[gIdx] & MASKS[sIdx]] - bulls);
}

function feedbackGuess(guess, sIdx) {
  const s = PERMS[sIdx];
  const bulls =
    (guess[0] === s[0]) +
    (guess[1] === s[1]) +
    (guess[2] === s[2]) +
    (guess[3] === s[3]);
  let mask = 0;
  for (const d of guess) mask |= 1 << d;
  return bulls * 5 + (POPCOUNT[mask & MASKS[sIdx]] - bulls);
}

// Group all secrets by feedback to the default first guess.
const buckets = new Map();
for (let sIdx = 0; sIdx < PERMS.length; sIdx++) {
  const bucket = feedbackGuess(FIRST_GUESS, sIdx);
  if (!buckets.has(bucket)) buckets.set(bucket, []);
  buckets.get(bucket).push(sIdx);
}

// Sort by (bulls, cows) for stable output.
const entries = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
if (entries.length !== 14) {
  throw new Error(`expected 14 reachable feedback keys, got ${entries.length}`);
}

function chooseOptimalSecondGuess(candidates) {
  const inCand = new Uint8Array(5040);
  for (const c of candidates) inCand[c] = 1;
  const counts = new Uint16Array(25);
  let bestIdx = -1;
  let bestWorst = Infinity;
  let bestSumSq = Infinity;
  let bestIn = false;
  for (let g = 0; g < 5040; g++) {
    counts.fill(0);
    let worst = 0;
    let sumSq = 0;
    for (let i = 0; i < candidates.length; i++) {
      const b = feedbackIdx(g, candidates[i]);
      const n = ++counts[b];
      if (n > worst) worst = n;
      sumSq += 2 * n - 1; // (n)^2 - (n-1)^2
    }
    const inc = inCand[g] === 1;
    if (
      worst < bestWorst ||
      (worst === bestWorst &&
        (sumSq < bestSumSq || (sumSq === bestSumSq && inc && !bestIn)))
    ) {
      bestWorst = worst;
      bestSumSq = sumSq;
      bestIn = inc;
      bestIdx = g;
    }
  }
  return { guess: PERMS[bestIdx].slice(), worst: bestWorst, expected: bestSumSq / candidates.length };
}

const table = {};
for (const [bucket, candidates] of entries) {
  const bulls = Math.floor(bucket / 5);
  const cows = bucket % 5;
  const key = `${bulls},${cows}`;
  const best = chooseOptimalSecondGuess(candidates);
  table[key] = best.guess;
  console.error(
    `key ${key}: bucket=${candidates.length} guess=[${best.guess.join(", ")}] worst=${best.worst} expected=${best.expected.toFixed(2)}`
  );
}

console.log("const TURN2_TABLE = {");
for (const [key, guess] of Object.entries(table)) {
  console.log(`  "${key}": [${guess.join(", ")}],`);
}
console.log("};");
