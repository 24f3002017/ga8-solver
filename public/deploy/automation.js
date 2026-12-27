// This module runs only in the dedicated deployment page. No exam data or browser storage.
const api = "https://api.github.com";
const workflow = ".github/workflows/deploy-preview.yml";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const base64 = bytes => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
const encodeText = text => new TextEncoder().encode(text);
const VALID_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "skipped", "neutral", "stale"]);

export class DeployError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function normalizeRepo(raw) {
  let value = String(raw ?? "").trim();
  if (!value) throw new DeployError("Enter your private GitHub repository (owner/repo).");
  if (/^https?:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new DeployError("Enter a valid GitHub repository as owner/repo or https://github.com/owner/repo.");
    }
    if (parsed.hostname !== "github.com") {
      throw new DeployError("Only github.com repositories are supported.");
    }
    value = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  } else {
    value = value.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  }
  const match = value.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/);
  if (!match || match[2] === "." || match[2] === ".." || match[2].includes("..")) {
    throw new DeployError("Enter a valid GitHub repository as owner/repo (for example, your-username/ga8-deploy).");
  }
  return value;
}

function classifyForbidden(response, message, context) {
  if (response.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const minutes = Number.isFinite(reset) && reset > 0
      ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000))
      : null;
    return minutes
      ? `GitHub API rate limit reached. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`
      : "GitHub API rate limit reached. Wait a few minutes before retrying.";
  }
  const lower = String(message || "").toLowerCase();
  if (lower.includes("workflow")) {
    return "Your token lacks Workflows read and write permission for this repository. Update the token permissions and try again.";
  }
  if (lower.includes("secret")) {
    return "Your token lacks Secrets read and write permission for this repository. Update the token permissions and try again.";
  }
  if (lower.includes("actions")) {
    return "Your token lacks Actions read and write permission for this repository. Update the token permissions and try again.";
  }
  if (context === "secrets") {
    return "Permission denied while uploading encrypted Actions secrets. Grant Secrets: Read and write for only this repository.";
  }
  if (context === "dispatch") {
    return "Permission denied while starting GitHub Actions. Grant Actions: Read and write for only this repository.";
  }
  if (context === "install") {
    return "Permission denied while writing Worker files. Grant Contents and Workflows: Read and write for only this repository.";
  }
  return "GitHub denied access (HTTP 403). Check the token’s expiry, selected repository, and Contents, Workflows, Actions, and Secrets (Read and write) permissions.";
}

export function github(token) {
  const cleaned = String(token ?? "").trim();
  if (!cleaned) {
    throw new DeployError("Paste your fine-grained GitHub token before deploying.");
  }
  if (!/^github_pat_[A-Za-z0-9_]+$/.test(cleaned)) {
    throw new DeployError("Use a fine-grained GitHub token starting with github_pat_. Classic tokens (ghp_) are not accepted.");
  }
  return async (path, method = "GET", data, binary = false, context = "") => {
    const headers = {
      Authorization: "Bearer " + cleaned,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2026-03-10",
    };
    if (data) headers["Content-Type"] = "application/json";
    for (let attempt = 0; attempt < 3; attempt++) {
      let response;
      try {
        response = await fetch(api + path, {
          method, headers, body: data ? JSON.stringify(data) : undefined,
          credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
          // Fetch removes Authorization on a cross-origin artifact redirect.
          redirect: binary ? "follow" : "error", signal: AbortSignal.timeout(20000),
        });
      } catch (err) {
        if (err?.name === "TimeoutError" || err?.name === "AbortError") {
          throw new DeployError(method === "GET"
            ? "GitHub request timed out. Check your connection and retry."
            : "GitHub request timed out before confirmation. Check your repository or Actions tab before retrying.");
        }
        if (method !== "GET") {
          throw new DeployError("GitHub did not confirm the request. Check your repository before retrying.");
        }
        if (attempt < 2) {
          await wait(1000 * 2 ** attempt);
          continue;
        }
        throw new DeployError("Could not reach GitHub. Check your connection and retry.");
      }
      if (response.ok) {
        if (response.status === 204) return null;
        return binary ? new Uint8Array(await response.arrayBuffer()) : response.json();
      }
      let serverMessage = "";
      try {
        const errBody = await response.json();
        if (typeof errBody?.message === "string") serverMessage = errBody.message;
      } catch {
        // Ignore non-JSON error responses; never expose raw bodies.
      }
      if (response.status === 401) {
        throw new DeployError("Invalid or expired GitHub token (HTTP 401). Copy a valid, unexpired fine-grained token and retry.", 401);
      }
      if (response.status === 403) {
        throw new DeployError(classifyForbidden(response, serverMessage, context), 403);
      }
      if (response.status === 404) {
        if (context === "repo") {
          throw new DeployError("Repository not found or not accessible to this token. Confirm owner/repo and select this repository in your token settings.", 404);
        }
        throw new DeployError("GitHub could not find the repository or workflow. Check repository access and Actions settings.", 404);
      }
      if (response.status === 409) {
        throw new DeployError("GitHub reported a repository conflict (empty repository or branch changed).", 409);
      }
      if (response.status === 422) {
        throw new DeployError("GitHub rejected the request (HTTP 422). Check the repository name, branch, workflow inputs, and Actions settings.", 422);
      }
      if (response.status === 429) {
        throw new DeployError("GitHub rate limit reached (HTTP 429). Wait a moment before retrying.", 429);
      }
      if (method !== "GET") {
        throw new DeployError("GitHub did not confirm the change. Check the repository or Actions tab before retrying.", response.status);
      }
      if (attempt < 2) await wait(1000 * 2 ** attempt);
    }
    throw new DeployError("GitHub is temporarily unavailable. Check the Actions run before retrying.");
  };
}

async function install(gh, path, branch, questions) {
  const response = await fetch("./bundle.json", { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new DeployError("Deployment bundle unavailable. Reload the page and retry.");
  const bundle = await response.json();
  const paths = [workflow, "deploy/preview.py", "deploy/worker.py"];
  for (const q of questions) {
    paths.push(q + "/wrangler.toml.example", q + (q === "q6" ? "/worker.js" : "/worker.mjs"));
  }
  for (const file of paths) {
    if (!bundle[file]) throw new DeployError("Worker source is missing from the deployment bundle.");
  }

  const ref = "/git/refs/heads/" + encodeURIComponent(branch);
  let parent;
  let commit;
  let existing;
  try {
    parent = (await gh(path + ref, "GET", undefined, false, "install")).object.sha;
    commit = await gh(path + "/git/commits/" + parent, "GET", undefined, false, "install");
    existing = await gh(path + "/git/trees/" + commit.tree.sha + "?recursive=1", "GET", undefined, false, "install");
  } catch (err) {
    // A brand-new private repo without a README has no commits yet (409 or 404 on ref).
    if (err?.status !== 409 && err?.status !== 404) throw err;
    const seedPath = "deploy/preview.py";
    await gh(path + "/contents/" + seedPath, "PUT", {
      message: "Initialize GA8 deployment files",
      content: base64(encodeText(bundle[seedPath])),
      branch,
    }, false, "install");
    // Wait briefly for GitHub's git ref view to reflect the initial commit.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        parent = (await gh(path + ref, "GET", undefined, false, "install")).object.sha;
        break;
      } catch (refErr) {
        if ((refErr?.status !== 409 && refErr?.status !== 404) || attempt === 4) throw refErr;
        await wait(500 * 2 ** attempt);
      }
    }
    commit = await gh(path + "/git/commits/" + parent, "GET", undefined, false, "install");
    existing = await gh(path + "/git/trees/" + commit.tree.sha + "?recursive=1", "GET", undefined, false, "install");
  }

  // A failed secret upload or partial bootstrap can be retried without overwriting a student's files.
  const files = existing.tree.filter(item => item.type !== "tree" && item.path !== "README.md");
  if (existing.truncated) {
    throw new DeployError("The repository already contains too many files. Use a new empty private repository.");
  }
  const existingPaths = new Set();
  if (files.length) {
    if (files.some(file => file.mode !== "100644" || !paths.includes(file.path))) {
      throw new DeployError("The repository already contains different files. Use a new empty private repository.");
    }
    for (const file of files) {
      const blob = await gh(path + "/git/blobs/" + file.sha, "GET", undefined, false, "install");
      if (blob.content.replace(/\s/g, "") !== base64(encodeText(bundle[file.path]))) {
        throw new DeployError("The repository no longer matches this deployment. Use a new empty private repository.");
      }
      existingPaths.add(file.path);
    }
  }
  const missing = paths.filter(file => !existingPaths.has(file));
  if (!missing.length) return;

  const tree = missing.map(file => ({
    path: file, mode: "100644", type: "blob", content: bundle[file],
  }));
  const next = await gh(path + "/git/trees", "POST", { base_tree: commit.tree.sha, tree }, false, "install");
  const created = await gh(path + "/git/commits", "POST", {
    message: "Install selected GA8 Workers and preview workflow", parents: [parent], tree: next.sha,
  }, false, "install");
  await gh(path + ref, "PATCH", { sha: created.sha, force: false }, false, "install");
}

export async function dispatch(gh, repoInput, questions, keys, prefix, progress) {
  const repo = normalizeRepo(repoInput);
  if (!questions.length || questions.some(q => !["q6", "q7", "q8"].includes(q) || !keys[q])) {
    throw new DeployError("Select a question and supply its attestation key.");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?$/.test(prefix)) {
    throw new DeployError("Choose a lowercase Worker prefix with up to 59 characters.");
  }
  await sodium.ready;
  const path = "/repos/" + repo;
  progress("Verifying repository access and privacy…");
  const [info, account] = await Promise.all([
    gh(path, "GET", undefined, false, "repo"),
    gh("/user", "GET", undefined, false, "repo"),
  ]);
  if (info.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new DeployError("GitHub returned a different repository than requested.");
  }
  if (info.owner?.type !== "User" || !account?.login || account.login !== info.owner.login) {
    throw new DeployError("Use a private repository owned by the same personal GitHub account as your token.");
  }
  if (info.private !== true) {
    throw new DeployError("Refusing to deploy from a public repository. Set the repository visibility to Private on GitHub and retry.");
  }
  const canonicalRepo = info.full_name;
  const canonicalPath = "/repos/" + canonicalRepo;
  const branch = info.default_branch || "main";
  progress("Installing the selected Workers in your private repository…");
  await install(gh, canonicalPath, branch, questions);
  progress("Encrypting and uploading attestation keys…");
  const publicKey = await gh(canonicalPath + "/actions/secrets/public-key", "GET", undefined, false, "secrets");
  const receiver = sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL);
  for (const q of questions) {
    const plaintext = encodeText(keys[q]);
    let encrypted;
    try {
      encrypted = sodium.crypto_box_seal(plaintext, receiver);
    } finally {
      sodium.memzero(plaintext);
      delete keys[q];
    }
    await gh(canonicalPath + "/actions/secrets/" + q.toUpperCase() + "_ATTEST_KEY", "PUT", {
      encrypted_value: base64(encrypted), key_id: publicKey.key_id,
    }, false, "secrets");
  }
  const pair = sodium.crypto_box_keypair();
  const inputs = { questions: questions.join(","), prefix, recipient: base64(pair.publicKey), accepted: "true" };
  progress("Starting GitHub Actions…");
  const endpoint = canonicalPath + "/actions/workflows/deploy-preview.yml/dispatches";
  let result;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      result = await gh(endpoint, "POST", { ref: branch, inputs, return_run_details: true }, false, "dispatch");
      break;
    } catch (err) {
      // Only a definitive workflow-not-found response is safe to retry (GitHub indexing lag).
      if (err.status !== 404 || attempt === 4) throw err;
      await wait(2000);
    }
  }
  if (!Number.isSafeInteger(result?.workflow_run_id) || result.workflow_run_id < 1) {
    throw new DeployError("GitHub accepted the dispatch but did not return a run ID. Open the Actions tab in your repository to monitor the run.");
  }
  return { repo: canonicalRepo, id: result.workflow_run_id, pair, questions, prefix };
}

export async function monitor(gh, run, progress) {
  const path = "/repos/" + run.repo + "/actions";
  const endpoint = path + "/runs/" + run.id;
  const deadline = Date.now() + 16 * 60 * 1000;
  while (Date.now() < deadline) {
    const status = await gh(endpoint, "GET", undefined, false, "dispatch");
    if (status.status === "completed") {
      if (status.conclusion !== "success") {
        const reason = VALID_CONCLUSIONS.has(status.conclusion) ? status.conclusion : "error";
        throw new DeployError(`Deployment stopped (${reason}). Open the linked GitHub Actions run to check the failed step before trying again.`);
      }
      let receipt;
      for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
        if (attempt) await wait(2000);
        const { artifacts } = await gh(endpoint + "/artifacts", "GET", undefined, false, "dispatch");
        receipt = artifacts.find(a => a.name === "preview-result.bin" && !a.expired);
      }
      if (!Number.isSafeInteger(receipt?.id)) {
        throw new DeployError("The encrypted result artifact is unavailable. Open the linked GitHub Actions run to inspect it.");
      }
      run.artifact = receipt.id;
      progress("Opening your encrypted result…");
      return gh(path + "/artifacts/" + receipt.id + "/zip", "GET", undefined, true, "dispatch");
    }
    progress(status.status === "in_progress"
      ? "Building, deploying and verifying your Workers…"
      : "Waiting for GitHub Actions to start…");
    await wait(5000);
  }
  throw new DeployError("Monitoring timed out after 16 minutes. The run may still be active. Open the linked GitHub Actions run before retrying.");
}

export async function openResult(run, bytes) {
  if (bytes.length > 65536) throw new DeployError("Unexpected result size.");
  // GitHub may wrap a single-file artifact in a ZIP on the REST download endpoint.
  if (bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const offset = 30 + view.getUint16(26, true) + view.getUint16(28, true);
    const length = view.getUint32(18, true);
    if (view.getUint32(22, true) > 65536 || offset + length > bytes.length) {
      throw new DeployError("Invalid encrypted result archive.");
    }
    const entry = bytes.slice(offset, offset + length);
    if (view.getUint16(8, true) === 0) bytes = entry;
    else if (view.getUint16(8, true) === 8) {
      const stream = new Blob([entry]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else throw new DeployError("Unsupported result archive.");
  }
  const data = sodium.crypto_box_seal_open(bytes, run.pair.publicKey, run.pair.privateKey);
  const result = JSON.parse(new TextDecoder().decode(data));
  sodium.memzero(data);
  if (!/^https:\/\/dash\.cloudflare\.com\/claim-preview\?claimToken=[A-Za-z0-9._~-]+$/.test(result.claim)) {
    throw new DeployError("Invalid Cloudflare claim link.");
  }
  for (const q of run.questions) {
    const url = result.urls[q];
    if (!url?.startsWith("https://" + run.prefix + "-" + q + ".") ||
        !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url)) {
      throw new DeployError("Unexpected Worker URL.");
    }
  }
  sodium.memzero(run.pair.privateKey);
  return result;
}
