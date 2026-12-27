import { DeployError, dispatch, github, monitor, openResult } from "./automation.js";

import { appConfig, authorize } from "./authorization.js";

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
  // The exam gets a one-way result channel. Detach before any authorization.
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
let app;
const suggested = "ga8-" + crypto.randomUUID().slice(0, 8);
el("repo").value = suggested;
el("prefix").value = suggested;

function take(id) {
  const field = el(id);
  const value = field.value;
  field.value = "";
  return value;
}

function clearSecrets() {
  for (const id of questions.map(q => q + "-key")) el(id).value = "";
}
window.addEventListener("pagehide", clearSecrets);

// Check availability before inviting anyone to enter attestation keys.
appConfig().then(config => {
  app = config;
  el("configure").hidden = false;
  progress("");
}).catch(err => {
  fail(err);
  reportToExam({ type: "unavailable" });
});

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
  for (const q of run.questions) {
    urls[q] = result.urls[q];
    const line = document.createElement("p");
    line.textContent = q.toUpperCase() + "  " + result.urls[q];
    const copy = document.createElement("button");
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
  const name = el("repo").value.trim();
  const prefix = el("prefix").value.trim();
  if (!/^ga8-[a-z0-9-]{3,54}$/.test(name) || !/^[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?$/.test(prefix)) {
    progress("Use a repository name starting with ga8- and a Worker prefix with lowercase letters, digits and hyphens.");
    return;
  }
  const button = el("deploy-button");
  button.disabled = true;
  el("configure").inert = true;
  const keys = {};
  let gh;
  try {
    const grant = await authorize(app, name, el("installed").checked, progress);
    const repository = grant.repo;
    gh = github(grant.token);
    el("repository").href = "https://github.com/" + repository;
    el("repository").hidden = false;
    for (const q of chosen) keys[q] = take(q + "-key");
    run = await dispatch(gh, repository, chosen, keys, prefix, progress);
    el("configure").hidden = true;
    el("run").href = "https://github.com/" + repository + "/actions/runs/" + run.id;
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
    if (gh) await gh("/installation/token", "DELETE").catch(() => {});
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
