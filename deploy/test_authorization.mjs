// No external requests or credentials. The ephemeral key is used only in this process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, createHash } from "node:crypto";
import { onRequestGet, onRequestPost } from "../functions/deploy/auth.js";
import { github } from "../public/deploy/automation.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GA8_APP_SLUG: "ga8-test",
  GA8_APP_CLIENT_ID: "mock-client",
  GA8_APP_CLIENT_SECRET: "mock-secret",
  GA8_APP_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }),
};
const origin = "https://ga8-solver.pages.dev";
const verifier = "v".repeat(43);
const state = createHash("sha256").update(verifier).digest("base64url");
const request = (overrides = {}, source = origin) => new Request(origin + "/deploy/auth", {
  method: "POST",
  headers: { Origin: source, "Content-Type": "application/json" },
  body: JSON.stringify({ code: "mock-code", verifier, state, name: "ga8-test", installed: true, ...overrides }),
});

test("configuration fails closed and never describes the app secret", async () => {
  assert.equal(onRequestGet({ env: {} }).status, 503);
  const config = onRequestGet({ env });
  assert.deepEqual(await config.json(), { slug: "ga8-test", clientId: "mock-client" });
  assert.equal(config.headers.get("cache-control"), "no-store");
});

test("reject cross-origin, malformed and mismatched authorization before any API call", async () => {
  assert.equal((await onRequestPost({ env, request: request({}, "https://other.invalid") })).status, 403);
  for (const input of [{ state: "wrong" }, { name: "other" }, { code: "" }, { installed: "yes" }]) {
    assert.equal((await onRequestPost({ env, request: request(input) })).status, 400);
  }
  assert.throws(() => github("github_pat_mock"));
});

for (const scenario of ["install", "returning", "all", "foreign", "missing", "unscoped"]) {
  test("GitHub App flow: " + scenario, async t => {
    const owner = { id: 23, login: "student", type: "User" };
    const rights = { contents: "write", actions: "write", workflows: "write", secrets: "write" };
    const installation = {
      id: 77, account: owner, app_slug: env.GA8_APP_SLUG, permissions: { ...rights, repository_creation: "write" },
      repository_selection: scenario === "all" ? "all" : "selected",
    };
    const repo = { id: 81, name: "ga8-test", full_name: "student/ga8-test", owner, private: true };
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const path = new URL(url).pathname;
      calls.push(path);
      assert.equal(options.redirect, "error");
      if (path === "/login/oauth/access_token") {
        assert.equal(options.body.get("code_verifier"), scenario === "install" ? null : verifier);
        return Response.json({ access_token: "ghu_mock" });
      }
      if (path === "/user") return Response.json(owner);
      if (path === "/user/installations") {
        if (scenario === "missing") delete installation.permissions.workflows;
        if (scenario === "foreign") installation.account = { ...owner, id: 99 };
        return Response.json({ installations: [installation] });
      }
      if (path === "/user/repos") {
        assert.deepEqual(JSON.parse(options.body), { name: repo.name, private: true, auto_init: true });
        return Response.json(repo);
      }
      if (path === "/app/installations/77/access_tokens") {
        assert.deepEqual(JSON.parse(options.body), { repository_ids: [81], permissions: rights });
        assert.match(options.headers.Authorization, /^Bearer ey/);
        return Response.json({ token: "ghs_mock", permissions: rights, repository_selection: "selected",
          repositories: scenario === "unscoped" ? [repo, { id: 99 }] : [repo] });
      }
      if (path === "/applications/mock-client/token" || path === "/installation/token") {
        assert.equal(options.method, "DELETE");
        return new Response(null, { status: 204 });
      }
      throw new Error("Unexpected URL");
    });
    const res = await onRequestPost({ env, request: request({ installed: scenario !== "install" }) });
    const output = await res.json();
    assert.equal(calls.at(-1), "/applications/mock-client/token");
    assert.doesNotMatch(JSON.stringify(output), /ghu_|mock-secret/);
    if (scenario === "install" || scenario === "returning") {
      assert.deepEqual(output, { repo: repo.full_name, token: "ghs_mock" });
    } else {
      assert.ok(!res.ok);
      assert.ok(!output.token);
      if (scenario !== "unscoped") assert.ok(!calls.includes("/user/repos"));
      else assert.ok(calls.includes("/installation/token"));
    }
  });
}
