import { DeployError, dispatch, github, monitor, normalizeRepo, openResult } from "./automation.js";

const el = id => document.getElementById(id);
const questions = ["q6", "q7", "q8"];
const EXAM_ORIGIN = "https://exam.sanand.workers.dev";
let examChannel;
const selection = location.hash.match(/^#workers=([678](?:,[678]){0,2})$/);
if (selection && window.opener) {
  const requested = new Set(selection[1].split(",").map(n => "q" + n));
  for (const q of questions) {
    el(q).checked = requested.has(q);
    el(q + "-key").disabled = !requested.has(q);
  }
  // The exam gets a one-way result channel. Detach before any token entry.
  const channel = new MessageChannel();
  window.opener.postMessage({ type: "ga8-deployment-ready" }, EXAM_ORIGIN, [channel.port2]);
  window.opener = null;
  examChannel = channel.port1;
}

function reportToExam(message) {
  if (!examChannel) return;
  examChannel.postMessage(message);
  examChannel.close();
  examChannel = null;
}

const progress = text => { el("status").textContent = text; };
const fail = err => progress(err instanceof DeployError ? err.message : "Deployment interrupted. Check GitHub before retrying.");
let run;
const suggested = "ga8-" + crypto.randomUUID().slice(0, 8);
el("prefix").value = suggested;
el("repo").placeholder = "your-username/" + suggested;
el("create-repo-link").href = "https://github.com/new?name=" + encodeURIComponent(suggested) + "&visibility=private";

function take(id) {
  const field = el(id);
  const value = field.value;
  field.value = "";
  return value;
}

function clearSecrets() {
  el("token").value = "";
  for (const id of questions.map(q => q + "-key")) el(id).value = "";
}
window.addEventListener("pagehide", clearSecrets);

for (const q of questions) {
  el(q).addEventListener("change", () => {
    el(q + "-key").disabled = !el(q).checked;
    if (!el(q).checked) take(q + "-key");
  });
}

async function showResult(bytes) {
  const result = await openResult(run, bytes);
  el("claim").href = result.claim;
  const urls = {};
  el("urls").replaceChildren();
  for (const q of run.questions) {
    urls[q] = result.urls[q];
    const line = document.createElement("p");
    line.textContent = q.toUpperCase() + "  " + result.urls[q];
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy URL";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(result.urls[q]);
        copy.textContent = "Copied";
      } catch {
        progress("Select the URL text to copy it.");
      }
    });
    line.append(" ", copy);
    el("urls").append(line);
  }
  el("fallback").hidden = true;
  el("result").hidden = false;
  progress("All selected Workers passed verification.");
  reportToExam({ type: "verified", urls });
  el("claim").focus();
}

el("deploy-button").addEventListener("click", async () => {
  const chosen = questions.filter(q => el(q).checked);
  if (!chosen.length || chosen.some(q => !el(q + "-key").value)) {
    progress("Select at least one question and enter its attestation key.");
    return;
  }
  if (!el("terms").checked) {
    progress("Review and accept Cloudflare’s terms before creating a temporary preview.");
    return;
  }
  let repo;
  try {
    repo = normalizeRepo(el("repo").value);
  } catch (err) {
    fail(err);
    el("repo").focus();
    return;
  }
  const prefix = el("prefix").value.trim();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?$/.test(prefix)) {
    progress("Use a Worker prefix with lowercase letters, digits and hyphens (up to 59 characters).");
    el("prefix").focus();
    return;
  }
  const rawToken = el("token").value.trim();
  if (!rawToken) {
    progress("Paste your fine-grained GitHub token before deploying.");
    el("token").focus();
    return;
  }
  const button = el("deploy-button");
  button.disabled = true;
  el("configure").inert = true;
  const keys = {};
  try {
    const token = take("token").trim();
    const gh = github(token);
    for (const q of chosen) keys[q] = take(q + "-key");
    run = await dispatch(gh, repo, chosen, keys, prefix, progress);
    el("repository").href = "https://github.com/" + run.repo;
    el("repository").hidden = false;
    el("configure").hidden = true;
    el("run").href = "https://github.com/" + run.repo + "/actions/runs/" + run.id;
    el("run").hidden = false;
    await showResult(await monitor(gh, run, progress));
  } catch (err) {
    if (run?.artifact) {
      el("artifact").href = el("run").href + "/artifacts/" + run.artifact;
      el("fallback").hidden = false;
      progress("The workflow succeeded. Open the encrypted result to finish.");
    } else {
      fail(err);
      button.disabled = !!run;
    }
  } finally {
    el("configure").inert = false;
    clearSecrets();
    for (const q of chosen) delete keys[q];
  }
});

el("file").addEventListener("change", async () => {
  const file = el("file").files[0];
  if (!file || file.size > 65536) return;
  try {
    await showResult(new Uint8Array(await file.arrayBuffer()));
  } catch {
    progress("The file does not match this run. Choose the encrypted result from the linked run.");
  }
});
