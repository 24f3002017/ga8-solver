// Offline unit and mocked browser tests for the single-token deployment page.
// Zero network access, zero stored tokens, zero GitHub App dependency.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundleText = readFileSync(path.join(ROOT, "public/deploy/bundle.json"), "utf8");
const bundle = JSON.parse(bundleText);

// Load the exact vendored browser libsodium scripts just like public/deploy/index.html does.
const sodiumCtx = vm.createContext({
  crypto: globalThis.crypto,
  console,
  TextEncoder,
  TextDecoder,
  Uint8Array,
  ArrayBuffer,
  DataView,
  Math,
  Date,
  setTimeout,
  clearTimeout,
});
sodiumCtx.self = sodiumCtx;
sodiumCtx.window = sodiumCtx;
sodiumCtx.globalThis = sodiumCtx;
vm.runInContext(readFileSync(path.join(ROOT, "public/deploy/libsodium.js"), "utf8"), sodiumCtx);
vm.runInContext(readFileSync(path.join(ROOT, "public/deploy/libsodium-wrappers.js"), "utf8"), sodiumCtx);
const sodium = sodiumCtx.sodium;
await sodium.ready;
globalThis.sodium = sodium;

const { DeployError, dispatch, github, monitor, normalizeRepo, openResult } = await import(
  "../public/deploy/automation.js"
);

const b64 = bytes => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
const TOKEN = "github_pat_mock_single_repo_token_123456";
const CLAIM = "https://dash.cloudflare.com/claim-preview?claimToken=dummy-token-123";
const WORKER_URL = q => `https://ga8-demo-${q}.example.workers.dev`;

function makeZipStored(filename, payload) {
  const name = Buffer.from(filename, "utf8");
  const data = Buffer.from(payload);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  return new Uint8Array(Buffer.concat([header, name, data]));
}

function makeMockGitHub({ empty = false, readme = true, existingFiles = {}, privateRepo = true, ownerLogin = "student", accountLogin = "student", runConclusion = "success", returnRunId = true, workflow404Count = 0, permissionError = null } = {}) {
  const state = {
    hasBranch: !empty,
    commitSha: "commit-0",
    treeSha: "tree-0",
    blobs: new Map(),
    files: new Map(),
    secrets: new Map(),
    calls: [],
    workflow404s: workflow404Count,
    runPolls: 0,
    lastRecipient: null,
  };
  if (readme && !empty) state.files.set("README.md", "# Test");
  for (const [k, v] of Object.entries(existingFiles)) {
    state.files.set(k, v);
  }
  const receiverKeys = sodium.crypto_box_keypair();
  let artifactBytes = null;

  const mockFetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === "ga8-solver.pages.dev" || parsed.pathname === "./bundle.json" || String(url) === "./bundle.json") {
      return Response.json(bundle);
    }
    if (parsed.hostname === "objects.actions.githubusercontent.com") {
      assert.equal(options.headers?.Authorization, undefined);
      return new Response(artifactBytes, { status: 200 });
    }
    assert.equal(parsed.hostname, "api.github.com");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.referrerPolicy, "no-referrer");
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    state.calls.push({ method, path: parsed.pathname, search: parsed.search, body });

    if (parsed.pathname === "/user") {
      return Response.json({ login: accountLogin, type: "User" });
    }
    if (parsed.pathname === "/repos/student/ga8-test" && method === "GET") {
      return Response.json({
        full_name: "student/ga8-test",
        private: privateRepo,
        default_branch: "main",
        owner: { login: ownerLogin, type: "User" },
      });
    }
    if (parsed.pathname === "/repos/student/ga8-test/git/refs/heads/main" && method === "GET") {
      if (!state.hasBranch) {
        return Response.json({ message: "Git Repository is empty." }, { status: 409 });
      }
      return Response.json({ object: { sha: state.commitSha } });
    }
    if (parsed.pathname.startsWith("/repos/student/ga8-test/contents/") && method === "PUT") {
      if (permissionError === "install") {
        return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
      }
      const filePath = parsed.pathname.slice("/repos/student/ga8-test/contents/".length);
      state.files.set(filePath, Buffer.from(body.content, "base64").toString("utf8"));
      state.hasBranch = true;
      state.commitSha = "commit-seed";
      return Response.json({ content: { path: filePath } }, { status: 201 });
    }
    if (parsed.pathname.startsWith("/repos/student/ga8-test/git/commits/") && method === "GET") {
      return Response.json({ tree: { sha: state.treeSha } });
    }
    if (parsed.pathname.startsWith("/repos/student/ga8-test/git/trees/") && method === "GET") {
      const tree = [];
      state.blobs.clear();
      let idx = 0;
      for (const [filePath, content] of state.files.entries()) {
        const sha = `blob-${++idx}`;
        state.blobs.set(sha, content);
        tree.push({ path: filePath, mode: "100644", type: "blob", sha });
      }
      return Response.json({ truncated: false, tree });
    }
    if (parsed.pathname.startsWith("/repos/student/ga8-test/git/blobs/") && method === "GET") {
      const sha = parsed.pathname.split("/").pop();
      return Response.json({ content: Buffer.from(state.blobs.get(sha), "utf8").toString("base64") });
    }
    if (parsed.pathname === "/repos/student/ga8-test/git/trees" && method === "POST") {
      if (permissionError === "workflow" && body.tree.some(t => t.path.startsWith(".github/workflows/"))) {
        return Response.json({ message: "refusing to allow a Personal Access Token to create or update workflow" }, { status: 403 });
      }
      for (const item of body.tree) state.files.set(item.path, item.content);
      state.treeSha = "tree-next";
      return Response.json({ sha: state.treeSha }, { status: 201 });
    }
    if (parsed.pathname === "/repos/student/ga8-test/git/commits" && method === "POST") {
      state.commitSha = "commit-next";
      return Response.json({ sha: state.commitSha }, { status: 201 });
    }
    if (parsed.pathname === "/repos/student/ga8-test/git/refs/heads/main" && method === "PATCH") {
      assert.equal(body.force, false);
      state.commitSha = body.sha;
      return Response.json({ object: { sha: state.commitSha } });
    }
    if (parsed.pathname === "/repos/student/ga8-test/actions/secrets/public-key" && method === "GET") {
      if (permissionError === "secrets") {
        return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
      }
      return Response.json({ key_id: "key-1", key: b64(receiverKeys.publicKey) });
    }
    if (parsed.pathname.startsWith("/repos/student/ga8-test/actions/secrets/") && method === "PUT") {
      const name = parsed.pathname.split("/").pop();
      state.secrets.set(name, body);
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname === "/repos/student/ga8-test/actions/workflows/deploy-preview.yml/dispatches" && method === "POST") {
      assert.equal(body.return_run_details, true);
      if (permissionError === "dispatch") {
        return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
      }
      if (state.workflow404s > 0) {
        state.workflow404s -= 1;
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      state.lastRecipient = body.inputs.recipient;
      const recipientBytes = sodium.from_base64(body.inputs.recipient, sodium.base64_variants.ORIGINAL);
      const questions = body.inputs.questions.split(",");
      const urls = Object.fromEntries(questions.map(q => [q, WORKER_URL(q)]));
      const sealed = sodium.crypto_box_seal(JSON.stringify({ urls, claim: CLAIM }), recipientBytes);
      artifactBytes = makeZipStored("preview-result.bin", sealed);
      if (!returnRunId) return new Response(null, { status: 204 });
      return Response.json({ workflow_run_id: 9001, run_url: "https://api.github.com/...", html_url: "https://github.com/..." });
    }
    if (parsed.pathname === "/repos/student/ga8-test/actions/runs/9001" && method === "GET") {
      state.runPolls += 1;
      if (state.runPolls === 1) return Response.json({ status: "in_progress", conclusion: null });
      return Response.json({ status: "completed", conclusion: runConclusion });
    }
    if (parsed.pathname === "/repos/student/ga8-test/actions/runs/9001/artifacts" && method === "GET") {
      return Response.json({ artifacts: [{ id: 55, name: "preview-result.bin", expired: false }] });
    }
    if (parsed.pathname === "/repos/student/ga8-test/actions/artifacts/55/zip" && method === "GET") {
      return new Response(artifactBytes, { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  return { state, receiverKeys, mockFetch };
}

test("normalizeRepo accepts owner/repo and GitHub URLs and rejects invalid values", () => {
  assert.equal(normalizeRepo("student/ga8-deploy"), "student/ga8-deploy");
  assert.equal(normalizeRepo("  https://github.com/student/ga8-deploy/  "), "student/ga8-deploy");
  assert.equal(normalizeRepo("https://github.com/student/ga8-deploy.git"), "student/ga8-deploy");
  for (const bad of ["", "student", "https://gitlab.com/a/b", "student/..", "a/b/c", "a/b..c"]) {
    assert.throws(() => normalizeRepo(bad), DeployError, `Should reject ${bad}`);
  }
});

test("github enforces fine-grained tokens only", () => {
  assert.throws(() => github(""), /Paste your fine-grained/);
  assert.throws(() => github("ghp_classicToken123456"), /fine-grained/);
  assert.throws(() => github("gho_oauthToken123456"), /fine-grained/);
  assert.throws(() => github("ghs_appToken123456"), /fine-grained/);
  assert.equal(typeof github(TOKEN), "function");
});

test("github classifies 401, 403 permissions, 403 rate limit, 404, 422, 429 and timeout clearly", async t => {
  let mode = 401;
  t.mock.method(globalThis, "fetch", async () => {
    if (mode === "timeout") {
      const e = new Error("timeout");
      e.name = "TimeoutError";
      throw e;
    }
    if (mode === "ratelimit") {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) },
      });
    }
    if (mode === "workflow403") {
      return Response.json({ message: "refusing to allow a Personal Access Token to create or update workflow" }, { status: 403 });
    }
    return Response.json({ message: "error" }, { status: mode });
  });
  const gh = github(TOKEN);
  await assert.rejects(() => gh("/user"), /Invalid or expired GitHub token/);
  mode = "ratelimit";
  await assert.rejects(() => gh("/user"), /rate limit reached/i);
  mode = "workflow403";
  await assert.rejects(() => gh("/repos/a/b/git/trees", "POST", {}), /Workflows read and write/);
  mode = 404;
  await assert.rejects(() => gh("/repos/a/b", "GET", undefined, false, "repo"), /Repository not found or not accessible/);
  mode = 422;
  await assert.rejects(() => gh("/repos/a/b", "POST", {}), /HTTP 422/);
  mode = 429;
  await assert.rejects(() => gh("/user"), /HTTP 429/);
  mode = "timeout";
  await assert.rejects(() => gh("/repos/a/b", "POST", {}), /timed out before confirmation/);
});

test("dispatch installs on README repo, encrypts secrets, sends return_run_details, monitors and decrypts", async t => {
  const { state, receiverKeys, mockFetch } = makeMockGitHub({ readme: true });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url) === "./bundle.json") return Response.json(bundle);
    return mockFetch(url, options);
  };
  t.after(() => { globalThis.fetch = origFetch; });
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = fn => { fn(); return 0; };
  t.after(() => { globalThis.setTimeout = origSetTimeout; });
  const statuses = [];
  const keys = { q6: "dummy-attest-6", q7: "dummy-attest-7" };
  const gh = github(TOKEN);
  const run = await dispatch(gh, "student/ga8-test", ["q6", "q7"], keys, "ga8-demo", s => statuses.push(s));

  // Keys must be deleted from caller object after encryption.
  assert.equal(keys.q6, undefined);
  assert.equal(keys.q7, undefined);

  // Secrets must be encrypted sealed boxes (not plaintext).
  assert.equal(state.secrets.size, 2);
  for (const [name, expected] of [["Q6_ATTEST_KEY", "dummy-attest-6"], ["Q7_ATTEST_KEY", "dummy-attest-7"]]) {
    const uploaded = state.secrets.get(name);
    assert.ok(!uploaded.encrypted_value.includes(expected));
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(uploaded.encrypted_value, sodium.base64_variants.ORIGINAL),
      receiverKeys.publicKey,
      receiverKeys.privateKey
    );
    assert.equal(new TextDecoder().decode(opened), expected);
  }

  // Only selected Workers + workflow + deploy scripts installed.
  assert.ok(state.files.has(".github/workflows/deploy-preview.yml"));
  assert.ok(state.files.has("q6/worker.js"));
  assert.ok(state.files.has("q7/worker.mjs"));
  assert.ok(!state.files.has("q8/worker.mjs"));

  // Never called GitHub App auth or installation token endpoints.
  assert.ok(!state.calls.some(c => c.path.includes("/installation/token") || c.path.includes("/deploy/auth")));

  const bytes = await monitor(gh, run, s => statuses.push(s));
  const result = await openResult(run, bytes);
  assert.equal(result.claim, CLAIM);
  assert.deepEqual(result.urls, { q6: WORKER_URL("q6"), q7: WORKER_URL("q7") });
});

test("dispatch handles completely empty private repo (no commits yet)", async t => {
  const { state, mockFetch } = makeMockGitHub({ empty: true });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url) === "./bundle.json") return Response.json(bundle);
    return mockFetch(url, options);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const gh = github(TOKEN);
  const run = await dispatch(gh, "https://github.com/student/ga8-test", ["q8"], { q8: "dummy-8" }, "ga8-demo", () => {});
  assert.equal(run.repo, "student/ga8-test");
  assert.ok(state.calls.some(c => c.method === "PUT" && c.path.endsWith("/contents/deploy/preview.py")));
  assert.ok(state.files.has(".github/workflows/deploy-preview.yml"));
  assert.ok(state.files.has("q8/worker.mjs"));
  assert.ok(!state.files.has("q6/worker.js"));
});

test("dispatch refuses public repo, foreign owner, and unrelated existing files", async t => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const pub = makeMockGitHub({ privateRepo: false });
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : pub.mockFetch(u, o);
  await assert.rejects(() => dispatch(github(TOKEN), "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {}), /public repository/);

  const foreign = makeMockGitHub({ ownerLogin: "student", accountLogin: "other" });
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : foreign.mockFetch(u, o);
  await assert.rejects(() => dispatch(github(TOKEN), "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {}), /same personal GitHub account/);

  const dirty = makeMockGitHub({ existingFiles: { "src/app.js": "console.log('keep me')" } });
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : dirty.mockFetch(u, o);
  await assert.rejects(() => dispatch(github(TOKEN), "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {}), /already contains different files/);
});

test("dispatch retries 404 on workflow indexing and handles 204 without run ID clearly", async t => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = fn => { fn(); return 0; };
  t.after(() => { globalThis.setTimeout = origSetTimeout; });

  const laggy = makeMockGitHub({ workflow404Count: 1 });
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : laggy.mockFetch(u, o);
  const run = await dispatch(github(TOKEN), "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {});
  assert.equal(run.id, 9001);

  const noId = makeMockGitHub({ returnRunId: false });
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : noId.mockFetch(u, o);
  await assert.rejects(() => dispatch(github(TOKEN), "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {}), /did not return a run ID/);
});

test("monitor reports failure conclusion clearly and rejects invalid result URLs", async t => {
  const { mockFetch } = makeMockGitHub({ runConclusion: "failure" });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : mockFetch(u, o);
  t.after(() => { globalThis.fetch = origFetch; });
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = fn => { fn(); return 0; };
  t.after(() => { globalThis.setTimeout = origSetTimeout; });

  const gh = github(TOKEN);
  const run = await dispatch(gh, "student/ga8-test", ["q7"], { q7: "k" }, "ga8-demo", () => {});
  await assert.rejects(() => monitor(gh, run, () => {}), /Deployment stopped \(failure\)/);

  const pair = sodium.crypto_box_keypair();
  const badSealed = sodium.crypto_box_seal(
    JSON.stringify({ claim: "https://evil.example/claim", urls: { q7: WORKER_URL("q7") } }),
    pair.publicKey
  );
  await assert.rejects(() => openResult({ pair, questions: ["q7"], prefix: "ga8-demo" }, badSealed), /Invalid Cloudflare claim link/);
});

test("mocked browser page.js runs without GitHub App, clears secrets, avoids storage, and returns verified URLs to exam channel", async () => {
  const html = readFileSync(path.join(ROOT, "public/deploy/index.html"), "utf8");
  assert.doesNotMatch(html, /authorization\.js|\/deploy\/auth|GitHub App availability|Authorize on GitHub/);
  assert.match(html, /Only select repositories/);
  assert.match(html, /All repositories/);
  assert.match(html, /<input id="token" type="password" autocomplete="off"/);

  const pageSource = readFileSync(path.join(ROOT, "public/deploy/page.js"), "utf8");
  const autoSource = readFileSync(path.join(ROOT, "public/deploy/automation.js"), "utf8");
  assert.doesNotMatch(pageSource + autoSource, /localStorage|sessionStorage|document\.cookie|\/deploy\/auth|authorization\.js|console\.log/);

  // Build minimal DOM and simulate exam popup MessageChannel handshake + click deploy.
  const elements = new Map();
  const makeEl = id => {
    const listeners = new Map();
    return {
      id, value: "", textContent: "", href: "", placeholder: "", hidden: false, disabled: false, checked: false, inert: false,
      files: [], children: [],
      addEventListener(type, fn) { listeners.set(type, fn); },
      async dispatch(type) { const fn = listeners.get(type); if (fn) return fn(); },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren() { this.children = []; },
      focus() {},
    };
  };
  for (const id of [
    "q6", "q7", "q8", "q6-key", "q7-key", "q8-key", "repo", "token", "prefix", "terms",
    "create-repo-link", "configure", "deploy-button", "status", "repository", "run",
    "fallback", "artifact", "file", "result", "claim", "urls",
  ]) {
    elements.set(id, makeEl(id));
  }
  elements.get("q6").checked = true;
  elements.get("q7").checked = true;
  elements.get("q8").checked = true;

  const sentToExam = [];
  const openerMessages = [];
  const port1 = {
    postMessage(msg) { sentToExam.push(msg); },
    close() {},
  };
  const port2 = {};
  const win = {
    opener: { postMessage(msg, origin, ports) { openerMessages.push({ msg, origin, ports }); } },
    addEventListener() {},
  };
  const mockDoc = {
    getElementById: id => elements.get(id),
    createElement: tag => makeEl(tag),
  };

  const { state, mockFetch } = makeMockGitHub({ empty: true });
  const moduleUrl = "data:text/javascript;base64," + Buffer.from(
    pageSource.replace(
      'from "./automation.js"',
      `from "data:text/javascript;base64,${Buffer.from(autoSource).toString("base64")}"`
    )
  ).toString("base64");

  const orig = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    MessageChannel: globalThis.MessageChannel,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
  };
  const forbidStorage = new Proxy({}, {
    get() { throw new Error("Browser storage must never be accessed"); },
  });
  globalThis.document = mockDoc;
  globalThis.window = win;
  globalThis.location = { hash: "#workers=7,8" };
  globalThis.MessageChannel = class { constructor() { this.port1 = port1; this.port2 = port2; } };
  globalThis.setTimeout = fn => { fn(); return 0; };
  globalThis.localStorage = forbidStorage;
  globalThis.sessionStorage = forbidStorage;
  globalThis.fetch = async (u, o) => String(u) === "./bundle.json" ? Response.json(bundle) : mockFetch(u, o);

  try {
    await import(moduleUrl);
    assert.equal(win.opener, null, "window.opener must be detached immediately");
    assert.equal(openerMessages.length, 1);
    assert.equal(openerMessages[0].origin, "https://exam.sanand.workers.dev");
    assert.equal(openerMessages[0].msg.type, "ga8-deployment-ready");
    assert.equal(elements.get("q6").checked, false);
    assert.equal(elements.get("q7").checked, true);
    assert.equal(elements.get("q8").checked, true);
    assert.equal(elements.get("q6-key").disabled, true);
    assert.match(elements.get("create-repo-link").href, /^https:\/\/github\.com\/new\?name=ga8-[a-f0-9]{8}&visibility=private$/);

    // Fill form and click deploy.
    elements.get("repo").value = "student/ga8-test";
    elements.get("token").value = TOKEN;
    elements.get("prefix").value = "ga8-demo";
    elements.get("q7-key").value = "dummy-q7";
    elements.get("q8-key").value = "dummy-q8";
    elements.get("terms").checked = true;

    await elements.get("deploy-button").dispatch("click");

    // Secrets must be cleared from DOM inputs.
    assert.equal(elements.get("token").value, "");
    assert.equal(elements.get("q7-key").value, "");
    assert.equal(elements.get("q8-key").value, "");

    // Result and exam channel must contain Claim URL + verified Worker URLs.
    assert.equal(elements.get("result").hidden, false);
    assert.equal(elements.get("claim").href, CLAIM);
    assert.deepEqual(sentToExam, [
      { type: "verified", urls: { q7: WORKER_URL("q7"), q8: WORKER_URL("q8") } },
    ]);
    assert.ok(!state.calls.some(c => c.path.includes("auth")));
  } finally {
    Object.assign(globalThis, orig);
  }
});
