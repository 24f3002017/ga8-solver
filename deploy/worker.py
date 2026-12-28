"""Build, deploy and verify a single student Worker inside GitHub Actions."""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time
import tomllib
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
SERVICES = {"q7": "ga8-q7-merkle-vault", "q8": "ga8-q8-codebreaker"}
NAME = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
WORKER_URL = rf"https://{NAME}\.{NAME}\.workers\.dev"


class DeploymentError(Exception):
    """Only fixed messages, validated Worker names and numeric codes may reach the Actions log."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def configuration(worker, override):
    if worker not in ("q6", "q7", "q8"):
        raise DeploymentError("Select q6, q7 or q8.")
    directory = ROOT / worker
    config = directory / "wrangler.toml"
    if not config.is_file():
        config = directory / "wrangler.toml.example"
    settings = tomllib.loads(config.read_text())
    entry = settings.get("main")
    if not entry or not (directory / entry).is_file():
        if worker == "q6":
            raise DeploymentError("Q6 needs your ledger Worker and matching Wrangler config. See q6/README.md.")
        raise DeploymentError("Missing Worker entry point. Check main in the Wrangler config.")
    if not (directory / entry).resolve().is_relative_to(directory):
        raise DeploymentError("Keep the Worker entry point inside its question directory.")
    name = override or settings.get("name", "")
    if not re.fullmatch(NAME, name):
        raise DeploymentError("Use a lowercase Worker name with letters, digits and internal hyphens only.")
    if settings.get("workers_dev") is False or settings.get("routes") or settings.get("route"):
        raise DeploymentError("Use a workers.dev configuration without custom routes for this workflow.")
    return config, name


def deployed_url(output, name):
    records = [json.loads(line) for line in output.read_text().splitlines()]
    targets = [
        target for record in records
        if record.get("type") == "deploy" and record.get("worker_name") == name
        for target in record.get("targets", [])
        if re.fullmatch(WORKER_URL, target) and target.startswith(f"https://{name}.")
    ]
    if len(targets) != 1:
        raise DeploymentError("No unique workers.dev URL returned. Check your Cloudflare subdomain and deployment.")
    return targets[0]


def verify(worker, url, key):
    """Check service identity and a new challenge without changing ledger or vault state."""
    opener = build_opener(NoRedirect())

    def read(path):
        # Cloudflare rejects urllib's default User-Agent on temporary workers.dev hosts (HTTP 403 / 1010).
        req = Request(
            url + path,
            headers={
                "Accept": "application/json",
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            },
        )
        with opener.open(req, timeout=8) as response:
            if response.status != 200 or response.headers.get_content_type() != "application/json":
                raise DeploymentError("Expected a JSON response from the Worker.")
            return json.loads(response.read(65536))

    for attempt in range(7):
        try:
            if worker == "q6":
                state = read("/state?run_id=verify-" + secrets.token_hex(12))
                if not isinstance(state.get("balances"), dict):
                    raise DeploymentError("Q6 must return a balances object from /state.")
            else:
                root = read("/")
                if root.get("ok") is not True or root.get("service") != SERVICES[worker]:
                    raise DeploymentError("Wrong Worker service. Check the selected question and Worker name.")
            nonce = secrets.token_hex(32)
            proof = read("/attest?nonce=" + nonce).get("proof")
            expected = hmac.new(key.encode(), nonce.encode(), hashlib.sha256).hexdigest()
            if isinstance(proof, str) and proof.isascii() and hmac.compare_digest(proof, expected):
                return
            raise DeploymentError("Attestation failed. Check the question-specific key and Worker binding.")
        except HTTPError as exc:
            if exc.code not in (404, 408, 429, 500, 502, 503, 504):
                raise DeploymentError(f"Worker verification returned HTTP {exc.code}.") from None
        except (URLError, TimeoutError, ConnectionError):
            pass
        if attempt < 6:
            time.sleep(min(2 ** attempt, 10))
    raise DeploymentError("Worker verification timed out. Check the deployment before retrying.")


def wrangler_error(output):
    # Wrangler renders API errors and their nested causes as [code: N].
    # The surrounding text can contain credentials, account IDs and claim links.
    plain = re.sub(r"\x1b\[[0-9;]*m", "", output)
    codes = list(dict.fromkeys(re.findall(r"\[code:[ \t]*([0-9]{1,9})\]", plain)))
    if not codes:
        return "No Cloudflare error code reported."
    label = "code" if len(codes) == 1 else "codes"
    return f"Cloudflare error {label}: {', '.join(codes)}."


def deploy(worker, override, dry_run, *, preview=False):
    config, name = configuration(worker, override)
    stage = "preview deployment" if preview else "deployment"
    if dry_run:
        stage = "dry run"
    context = f"{worker.upper()} ({name}) {stage}"
    temp = Path(os.environ["RUNNER_TEMP"])
    wrangler = temp / "tools/node_modules/.bin/wrangler"
    command = [str(wrangler), "deploy", "--name", name]
    env = os.environ.copy()
    key = env.pop("ATTEST_KEY", "")
    env["WRANGLER_SEND_METRICS"] = "false"
    env["CI"] = "true"
    secret_input = ""
    if dry_run:
        command.append("--dry-run")
        env.pop("CLOUDFLARE_API_TOKEN", None)
        env.pop("CLOUDFLARE_ACCOUNT_ID", None)
    else:
        if preview:
            env.pop("CLOUDFLARE_API_TOKEN", None)
            env.pop("CLOUDFLARE_ACCOUNT_ID", None)
            command.append("--temporary")
        elif not env.get("CLOUDFLARE_API_TOKEN") or not env.get("CLOUDFLARE_ACCOUNT_ID"):
            raise DeploymentError("Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Actions secrets.")
        if not key:
            raise DeploymentError(f"Set {worker.upper()}_ATTEST_KEY in Actions secrets.")
        # Upload the key with the code in one deployment. It never enters argv or a file.
        command.extend(["--secrets-file", "/dev/stdin"])
        secret_input = json.dumps({"ATTEST_KEY": key})

    # Wrangler selects its parser by extension and resolves main relative to the config.
    with tempfile.TemporaryDirectory(dir=temp) as scratch, tempfile.NamedTemporaryFile(
        dir=config.parent, suffix=".toml"
    ) as settings:
        settings.write(config.read_bytes())
        settings.flush()
        command.extend(["--config", settings.name])
        output = Path(scratch) / "deploy.jsonl"
        env["WRANGLER_OUTPUT_FILE_PATH"] = str(output)
        try:
            result = subprocess.run(
                command, input=secret_input, text=True, errors="replace", env=env, cwd=config.parent,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=240,
            )
        except subprocess.TimeoutExpired:
            raise DeploymentError(
                f"{context}: Wrangler timed out. Check the Cloudflare dashboard before retrying."
            ) from None
        if result.returncode:
            raise DeploymentError(f"{context}: Wrangler failed. {wrangler_error(result.stdout)}")
        if dry_run:
            print(f"{worker.upper()} dry run passed.")
            return
        url = deployed_url(output, name)
        if preview:
            # Wrangler prints a bearer claim link. Keep its entire output in memory.
            claim = re.search(r"Claim URL:\s*(https://dash\.cloudflare\.com/claim-preview\?claimToken=[A-Za-z0-9._~-]+)", result.stdout)
            if not claim:
                raise DeploymentError("Cloudflare did not return a supported claim link. Check preview availability.")
    verify(worker, url, key)
    if preview:
        return url, claim.group(1)
    (temp / "verified-url.txt").write_text(url + "\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        summary.write(f"## {worker.upper()} verified\n\n{url}\n\nDeployed to your account. No claim is required.\n")
    print(f"{worker.upper()} verified. See the run summary for the URL.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        deploy(os.environ.get("WORKER"), os.environ.get("WORKER_NAME"), args.dry_run)
    except DeploymentError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        sys.exit("Could not read the configuration or verify the deployment. Check Wrangler and the Worker response.")
