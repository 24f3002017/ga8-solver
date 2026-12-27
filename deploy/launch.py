"""Dispatch and monitor a student-owned workflow without storing a GitHub token."""
import argparse
import getpass
import io
import json
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener
import warnings
from zipfile import BadZipFile, ZipFile

from worker import NAME, WORKER_URL, NoRedirect

API = "https://api.github.com"
WORKFLOW = "deploy-workers.yml"


class LaunchError(Exception):
    pass


def request(url, token=None, payload=None, download=False):
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10"}
    if token:
        headers["Authorization"] = "Bearer " + token
    body = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode()
    req = Request(url, headers=headers, data=body)
    opener = build_opener(NoRedirect())
    # A lost response to a dispatch can still mean GitHub started the run.
    for attempt in range(3):
        try:
            with opener.open(req, timeout=15) as response:
                if payload is not None and response.status == 204:
                    raise LaunchError("GitHub accepted the dispatch without a run ID. Open Actions to follow it.")
                data = response.read(1024 * 1024 + 1)
                if len(data) > 1024 * 1024:
                    raise LaunchError("Unexpectedly large GitHub response.")
                return data if download else json.loads(data)
        except HTTPError as exc:
            if download and token and exc.code == 302:
                location = exc.headers.get("Location", "")
                signed = urlsplit(location)
                if signed.scheme != "https" or not signed.hostname or not signed.hostname.endswith(
                    (".githubusercontent.com", ".blob.core.windows.net", ".actions.githubusercontent.com")
                ) or signed.username or signed.password:
                    raise LaunchError("Unexpected artifact host. Open the GitHub run summary instead.") from None
                # The signed download URL must never receive the GitHub bearer token.
                return request(location, download=True)
            if exc.code in (401, 403):
                raise LaunchError("Check token expiry, repository selection and Actions read/write access.") from None
            if exc.code == 404:
                raise LaunchError("Check the repository, workflow on the default branch and Actions access.") from None
            if exc.code == 422:
                raise LaunchError("Check the branch and workflow inputs in your deployment repository.") from None
            if exc.code not in (408, 429, 500, 502, 503, 504):
                raise LaunchError(f"GitHub request failed (HTTP {exc.code}).") from None
        except (URLError, TimeoutError, ConnectionError):
            pass
        if payload is not None:
            raise LaunchError("Dispatch status unknown. Check the Actions tab before retrying.")
        if attempt < 2:
            time.sleep(2 ** attempt)
    raise LaunchError("GitHub is temporarily unavailable. Check the run in Actions before retrying.")


def verified_url(api, run_id, worker, token):
    result = request(f"{api}/runs/{run_id}/artifacts", token)
    artifacts = [a for a in result["artifacts"] if a["name"] == f"verified-{worker}" and not a["expired"]]
    if len(artifacts) != 1 or not isinstance(artifacts[0]["id"], int):
        raise LaunchError("Verified URL artifact missing or expired. Check the run summary.")
    archive = request(f"{api}/artifacts/{artifacts[0]['id']}/zip", token, download=True)
    with ZipFile(io.BytesIO(archive)) as files:
        info = files.getinfo("verified-url.txt")
        if info.file_size > 256:
            raise LaunchError("Invalid URL artifact.")
        url = files.read(info).decode().strip()
    if not re.fullmatch(WORKER_URL, url):
        raise LaunchError("Invalid Worker URL. Check the run summary.")
    return url


def launch(repo, worker, branch, name, token):
    api = f"{API}/repos/{repo}/actions"
    inputs = {"worker": worker}
    if name:
        inputs["worker_name"] = name
    response = request(
        f"{api}/workflows/{WORKFLOW}/dispatches",
        token,
        {"ref": branch, "inputs": inputs, "return_run_details": True},
    )
    run_id = response.get("workflow_run_id")
    if type(run_id) is not int or run_id < 1:
        raise LaunchError("No run ID returned. Check the Actions tab before retrying.")
    print(f"Monitor https://github.com/{repo}/actions/runs/{run_id}", flush=True)
    deadline = time.monotonic() + 720
    previous = None
    while time.monotonic() < deadline:
        run = request(f"{api}/runs/{run_id}", token)
        status = run["status"]
        if status == "completed":
            if run["conclusion"] != "success":
                raise LaunchError("Deployment did not succeed. Check the failed step in the linked run.")
            url = verified_url(api, run_id, worker, token)
            if name and not url.startswith(f"https://{name}."):
                raise LaunchError("The returned URL does not match your requested Worker name.")
            return url
        if status != previous:
            print("Running" if status == "in_progress" else "Waiting for GitHub Actions", flush=True)
            previous = status
        time.sleep(5)
    raise LaunchError("Monitoring timed out. The run may still be active. Check the link before retrying.")


def main():
    parser = argparse.ArgumentParser(description="Deploy from your own GitHub repository.")
    parser.add_argument("repo", help="owner/repository")
    parser.add_argument("worker", choices=("q6", "q7", "q8"))
    parser.add_argument("--branch", default="main")
    parser.add_argument("--name", help="Override the Worker name for this run")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", args.repo) or args.repo.endswith(("/.", "/..")):
        parser.error("Use owner/repository, without a URL.")
    if args.name and not re.fullmatch(NAME, args.name):
        parser.error("Use a lowercase Worker name with letters, digits and internal hyphens only.")
    if not sys.stdin.isatty():
        raise LaunchError("Run this command in an interactive terminal for hidden token entry.")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        token = getpass.getpass("Fine-grained GitHub token for this repository (hidden): ").strip()
    if not token.startswith("github_pat_") or not token.isascii() or any(c.isspace() for c in token):
        raise LaunchError("Use a fine-grained GitHub token with Actions read/write for this repository only.")
    url = launch(args.repo, args.worker, args.branch, args.name, token)
    print(f"{args.worker.upper()} verified at {url}")
    print("Deployed to your own Cloudflare account. No claim is required.")


if __name__ == "__main__":
    try:
        main()
    except LaunchError as exc:
        sys.exit(str(exc))
    except (getpass.GetPassWarning, EOFError, KeyboardInterrupt):
        sys.exit("Stopped. Check Actions for an active run before retrying.")
    except (OSError, ValueError, TypeError, AttributeError, KeyError, BadZipFile):
        sys.exit("Could not read the GitHub response. Check Actions for the run and its summary.")
