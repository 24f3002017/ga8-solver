// This module runs only in the dedicated deployment page. No exam data or browser storage.
const api = "https://api.github.com";
const workflow = ".github/workflows/deploy-preview.yml";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const base64 = bytes => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);

export class DeployError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function github(token) {
  if (!/^github_pat_[A-Za-z0-9_]+$/.test(token)) {
    throw new DeployError("Use a fine-grained GitHub token. Classic tokens are not accepted.");
  }
  return async (path, method = "GET", data, binary = false) => {
    const headers = {
      Authorization: "Bearer " + token,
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
      } catch {
        if (method !== "GET") throw new DeployError("GitHub did not confirm the request. Check your repository before retrying.");
      }
      if (response?.ok) {
        if (response.status === 204) return null;
        return binary ? new Uint8Array(await response.arrayBuffer()) : response.json();
      }
      if (response?.status === 401 || response?.status === 403) {
        throw new DeployError("Check the token’s expiry, permissions and selected repository. Also check GitHub rate limits.");
      }
      if (response?.status === 404) throw new DeployError("GitHub could not find the repository or workflow. Check access and Actions settings.", 404);
      if (response?.status === 422) throw new DeployError("GitHub rejected the request. Check the repository name, branch and workflow inputs.");
      if (method !== "GET") throw new DeployError("GitHub did not confirm the change. Check the repository or Actions tab before retrying.");
      if (attempt < 2) await wait(1000 * 2 ** attempt);
    }
    throw new DeployError("GitHub is temporarily unavailable. Check the Actions run before retrying.");
  };
}

export async function createRepository(gh, name) {
  if (!/^ga8-[a-z0-9-]{3,54}$/.test(name)) throw new DeployError("Choose a valid deployment repository name.");
  const repo = await gh("/user/repos", "POST", { name, private: true, auto_init: true });
  if (!repo.private || repo.owner?.type !== "User" || repo.name !== name ||
      !/^[A-Za-z0-9-]+$/.test(repo.owner.login)) {
    throw new DeployError("GitHub did not confirm a private personal repository. No files were sent.");
  }
  return repo.owner.login + "/" + repo.name;
}

async function install(gh, path, branch, questions) {
  const response = await fetch("./bundle.json", { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new DeployError("Deployment bundle unavailable. Reload the page and retry.");
  const bundle = await response.json();
  const paths = [workflow, "deploy/preview.py", "deploy/worker.py"];
  for (const q of questions) {
    paths.push(q + "/wrangler.toml.example", q + (q === "q6" ? "/worker.js" : "/worker.mjs"));
  }
  const ref = "/git/refs/heads/" + encodeURIComponent(branch);
  const parent = (await gh(path + ref)).object.sha;
  const commit = await gh(path + "/git/commits/" + parent);
  const existing = await gh(path + "/git/trees/" + commit.tree.sha + "?recursive=1");
  const tree = paths.map(file => {
    if (!bundle[file]) throw new DeployError("Worker source is missing from the deployment bundle.");
    return { path: file, mode: "100644", type: "blob", content: bundle[file] };
  });
  // A failed secret upload can be retried without overwriting a student's files.
  const files = existing.tree.filter(item => item.type !== "tree" && item.path !== "README.md");
  if (existing.truncated || files.length) {
    if (existing.truncated || files.length !== tree.length ||
        files.some(file => file.mode !== "100644" || !paths.includes(file.path))) {
      throw new DeployError("The repository already contains different files. Start with a new private repository.");
    }
    for (const file of files) {
      const blob = await gh(path + "/git/blobs/" + file.sha);
      if (blob.content.replace(/\s/g, "") !== base64(new TextEncoder().encode(bundle[file.path]))) {
        throw new DeployError("The repository no longer matches this deployment. Start a new repository.");
      }
    }
    return;
  }
  const next = await gh(path + "/git/trees", "POST", { base_tree: commit.tree.sha, tree });
  const created = await gh(path + "/git/commits", "POST", {
    message: "Install selected GA8 Workers and preview workflow", parents: [parent], tree: next.sha,
  });
  await gh(path + ref, "PATCH", { sha: created.sha, force: false });
}

export async function dispatch(gh, repo, questions, keys, prefix, progress) {
  if (!questions.length || questions.some(q => !["q6", "q7", "q8"].includes(q) || !keys[q])) {
    throw new DeployError("Select a question and supply its attestation key.");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?$/.test(prefix)) {
    throw new DeployError("Choose a lowercase Worker prefix with up to 59 characters.");
  }
  await sodium.ready;
  const path = "/repos/" + repo;
  const [info, account] = await Promise.all([gh(path), gh("/user")]);
  if (info.private !== true || info.full_name !== repo || info.owner.type !== "User" ||
      !account.login || account.login !== info.owner.login) {
    throw new DeployError("Use a token from the account that owns this private repository.");
  }
  progress("Installing the selected Workers in your private repository…");
  await install(gh, path, info.default_branch, questions);
  const publicKey = await gh(path + "/actions/secrets/public-key");
  const receiver = sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL);
  for (const q of questions) {
    const plaintext = new TextEncoder().encode(keys[q]);
    let encrypted;
    try {
      encrypted = sodium.crypto_box_seal(plaintext, receiver);
    } finally {
      sodium.memzero(plaintext);
      delete keys[q];
    }
    await gh(path + "/actions/secrets/" + q.toUpperCase() + "_ATTEST_KEY", "PUT", {
      encrypted_value: base64(encrypted), key_id: publicKey.key_id,
    });
  }
  const pair = sodium.crypto_box_keypair();
  const inputs = { questions: questions.join(","), prefix, recipient: base64(pair.publicKey), accepted: "true" };
  progress("Starting GitHub Actions…");
  const endpoint = path + "/actions/workflows/deploy-preview.yml/dispatches";
  let result;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      result = await gh(endpoint, "POST", { ref: info.default_branch, inputs });
      break;
    } catch (err) {
      // Only a definitive workflow-not-found response is safe to retry.
      if (err.status !== 404 || attempt === 4) throw err;
      await wait(2000);
    }
  }
  if (!Number.isSafeInteger(result?.workflow_run_id) || result.workflow_run_id < 1) {
    throw new DeployError("GitHub did not return a run ID. Check Actions before retrying.");
  }
  return { repo, id: result.workflow_run_id, pair, questions, prefix };
}

export async function monitor(gh, run, progress) {
  const path = "/repos/" + run.repo + "/actions";
  const endpoint = path + "/runs/" + run.id;
  const deadline = Date.now() + 16 * 60 * 1000;
  while (Date.now() < deadline) {
    const status = await gh(endpoint);
    if (status.status === "completed") {
      if (status.conclusion !== "success") {
        throw new DeployError("Deployment stopped. Open the linked run to check the failed step before trying again.");
      }
      let receipt;
      for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
        if (attempt) await wait(2000);
        const { artifacts } = await gh(endpoint + "/artifacts");
        receipt = artifacts.find(a => a.name === "preview-result.bin" && !a.expired);
      }
      if (!Number.isSafeInteger(receipt?.id)) throw new DeployError("The encrypted result is unavailable. Check the run.");
      run.artifact = receipt.id;
      progress("Opening your encrypted result…");
      return gh(path + "/artifacts/" + receipt.id + "/zip", "GET", undefined, true);
    }
    progress(status.status === "in_progress" ? "Building, deploying and verifying your Workers…" : "Waiting for GitHub Actions…");
    await wait(5000);
  }
  throw new DeployError("Monitoring timed out. The run may still be active. Check GitHub before retrying.");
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
