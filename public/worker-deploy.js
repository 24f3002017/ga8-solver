// Build links and a terminal command from public configuration only.
(() => {
  const repo = document.getElementById("worker-repo");
  const question = document.getElementById("worker-question");
  const name = document.getElementById("worker-name");
  const status = document.getElementById("worker-status");
  const actions = document.getElementById("worker-actions");
  const command = document.getElementById("worker-command");
  const workflow = document.getElementById("worker-workflow");
  const settings = document.getElementById("worker-secrets");

  function update() {
    const repository = repo.value.trim();
    const worker = question.value;
    const customName = name.value.trim();
    const key = worker.toUpperCase() + "_ATTEST_KEY";
    actions.hidden = true;
    command.textContent = "";
    workflow.removeAttribute("href");
    settings.removeAttribute("href");
    if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) {
      status.textContent = "Enter your own owner/repository. The required key is " + key + ".";
      return;
    }
    if (customName && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(customName)) {
      status.textContent = "Use lowercase letters, digits and internal hyphens for the Worker name.";
      return;
    }
    const base = "https://github.com/" + repository;
    workflow.href = base + "/actions/workflows/deploy-workers.yml";
    settings.href = base + "/settings/secrets/actions";
    command.textContent = "python3 deploy/launch.py " + repository + " " + worker +
      (customName ? " --name " + customName : "");
    status.textContent = "Required key " + key + ". " +
      (worker === "q6" ? "Add your ledger Worker to q6/ before deploying." : "Use the included Worker or your own compatible implementation.");
    actions.hidden = false;
  }

  repo.addEventListener("input", update);
  question.addEventListener("change", update);
  name.addEventListener("input", update);
  update();
})();
