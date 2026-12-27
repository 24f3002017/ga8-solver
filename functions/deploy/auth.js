// Same-origin GitHub App broker. No session database, cookies or GitHub token proxy.
const ORIGIN = "https://ga8-solver.pages.dev";
const CALLBACK = ORIGIN + "/deploy/authorized";
const API = "https://api.github.com";
const permissions = { contents: "write", workflows: "write", actions: "write", secrets: "write" };
const encode = value => new TextEncoder().encode(value);
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const json64 = value => b64url(encode(JSON.stringify(value)));

function reply(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" },
  });
}

function configured(env) {
  return /^[a-z0-9-]+$/.test(env.GA8_APP_SLUG || "") && env.GA8_APP_CLIENT_ID &&
    env.GA8_APP_CLIENT_SECRET && env.GA8_APP_PRIVATE_KEY;
}

export function onRequestGet({ env }) {
  if (!configured(env)) return reply({ error: "GitHub App setup is incomplete. Contact the site owner." }, 503);
  return reply({ slug: env.GA8_APP_SLUG, clientId: env.GA8_APP_CLIENT_ID });
}

class AuthorizationError extends Error {}

async function api(path, token, method = "GET", payload) {
  const response = await fetch(API + path, {
    method, redirect: "error", signal: AbortSignal.timeout(12000),
    headers: {
      Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
      "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10",
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (!response.ok) {
    throw new AuthorizationError("GitHub denied the request. Check App installation and repository permissions.");
  }
  return response.status === 204 ? null : response.json();
}

async function appJwt(env) {
  const pem = env.GA8_APP_PRIVATE_KEY.trim().replaceAll("\\n", "\n");
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), char => char.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const now = Math.floor(Date.now() / 1000);
  const message = json64({ alg: "RS256", typ: "JWT" }) + "." +
    json64({ iat: now - 30, exp: now + 300, iss: env.GA8_APP_CLIENT_ID });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encode(message));
  return message + "." + b64url(new Uint8Array(signature));
}

async function exchange(env, code, verifier) {
  const body = new URLSearchParams({
    client_id: env.GA8_APP_CLIENT_ID, client_secret: env.GA8_APP_CLIENT_SECRET,
    code, redirect_uri: CALLBACK,
  });
  if (verifier) body.set("code_verifier", verifier);
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { Accept: "application/json" },
  });
  const data = await res.json();
  if (!res.ok || !data.access_token?.startsWith("ghu_")) {
    throw new AuthorizationError("GitHub authorization expired or was denied. Start again.");
  }
  return data.access_token;
}

async function createDeployment(env, userToken, name) {
  const [user, list] = await Promise.all([api("/user", userToken), api("/user/installations", userToken)]);
  const installation = list.installations.find(item =>
    item.account?.id === user.id && item.account.type === "User" && item.app_slug === env.GA8_APP_SLUG
  );
  if (!installation || !Number.isSafeInteger(installation.id) ||
      installation.repository_selection !== "selected" || installation.suspended_at) {
    throw new AuthorizationError("Install the App on your personal account with selected repositories only.");
  }
  const rights = installation.permissions;
  if (rights.repository_creation !== "write" || Object.keys(permissions).some(k => rights[k] !== "write")) {
    throw new AuthorizationError("The GitHub App is missing deployment permissions. Contact the site owner.");
  }
  const jwt = await appJwt(env);
  const repo = await api("/user/repos", userToken, "POST", { name, private: true, auto_init: true });
  if (!repo.private || repo.owner?.id !== user.id || repo.name !== name ||
      repo.full_name !== user.login + "/" + name || !Number.isSafeInteger(repo.id)) {
    throw new AuthorizationError("GitHub did not confirm a private repository owned by your account.");
  }
  const grant = await api("/app/installations/" + installation.id + "/access_tokens", jwt, "POST", {
    repository_ids: [repo.id], permissions,
  });
  if (!grant.token?.startsWith("ghs_") || grant.repository_selection !== "selected" ||
      grant.repositories?.length !== 1 || grant.repositories[0].id !== repo.id ||
      Object.keys(permissions).some(k => grant.permissions?.[k] !== permissions[k]) ||
      Object.keys(grant.permissions).some(k => k !== "metadata" && !Object.hasOwn(permissions, k))) {
    if (grant.token?.startsWith("ghs_")) await api("/installation/token", grant.token, "DELETE").catch(() => {});
    throw new AuthorizationError("GitHub did not return a repository-only grant. Deployment stopped.");
  }
  return { repo: repo.full_name, token: grant.token };
}

export async function onRequestPost({ request, env }) {
  if (!configured(env)) return reply({ error: "GitHub App setup is incomplete. Contact the site owner." }, 503);
  if (request.headers.get("Origin") !== ORIGIN || request.headers.get("Content-Type") !== "application/json") {
    return reply({ error: "Open the deployment page directly." }, 403);
  }
  try {
    const { code, state, verifier, name, installed } = await request.json();
    if (typeof code !== "string" || !/^[a-zA-Z0-9_-]{8,256}$/.test(code) || !/^[a-zA-Z0-9_-]{43}$/.test(verifier) ||
        !/^ga8-[a-z0-9-]{3,54}$/.test(name) || typeof installed !== "boolean" ||
        b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encode(verifier)))) !== state) {
      return reply({ error: "Invalid authorization response. Start again." }, 400);
    }
    const userToken = await exchange(env, code, installed ? verifier : null);
    try {
      return reply(await createDeployment(env, userToken, name));
    } finally {
      // The wider user grant is no longer needed, even when repo creation fails.
      const basic = btoa(env.GA8_APP_CLIENT_ID + ":" + env.GA8_APP_CLIENT_SECRET);
      await fetch(API + "/applications/" + env.GA8_APP_CLIENT_ID + "/token", {
        method: "DELETE", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { Authorization: "Basic " + basic, "Content-Type": "application/json" },
        body: JSON.stringify({ access_token: userToken }),
      }).catch(() => {});
    }
  } catch (error) {
    return reply({ error: error instanceof AuthorizationError ? error.message :
      "GitHub authorization failed. Check your account before starting a new deployment." }, 502);
  }
}
