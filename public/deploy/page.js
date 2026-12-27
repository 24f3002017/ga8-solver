import { DeployError, createRepository, dispatch, github, monitor, openResult } from "./automation.js";

const el = id => document.getElementById(id);
const questions = ["q6", "q7", "q8"];
const progress = text => { el("status").textContent = text; };
const fail = err => progress(err instanceof DeployError ? err.message : "Deployment interrupted. Check GitHub before retrying.");
let repository;
let run;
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
  for (const id of ["creation", "access", ...questions.map(q => q + "-key")]) el(id).value = "";
}
window.addEventListener("pagehide", clearSecrets);

for (const q of questions) {
  el(q).addEventListener("change", () => {
    el(q + "-key").disabled = !el(q).checked;
    if (!el(q).checked) take(q + "-key");
  });
}

el("create-button").addEventListener("click", async () => {
  const button = el("create-button");
  button.disabled = true;
  try {
    progress("Creating a private GitHub repository…");
    repository = await createRepository(github(take("creation").trim()), el("repo").value.trim());
    el("repository").textContent = repository;
    el("repository").href = "https://github.com/" + repository;
    el("create").hidden = true;
    el("configure").hidden = false;
    progress("");
    el("access").focus();
  } catch (err) {
    fail(err);
    button.disabled = false;
  }
});

async function showResult(bytes) {
  const result = await openResult(run, bytes);
  el("claim").href = result.claim;
  for (const q of run.questions) {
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
  const button = el("deploy-button");
  button.disabled = true;
  const keys = {};
  try {
    const gh = github(take("access").trim());
    for (const q of chosen) keys[q] = take(q + "-key");
    run = await dispatch(gh, repository, chosen, keys, el("prefix").value.trim(), progress);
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
