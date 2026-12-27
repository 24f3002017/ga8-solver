"""One temporary account per workflow run. Only the initiating tab can open the result."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from worker import DeploymentError, deploy


def seal(result, recipient, temp):
    # Use the same maintained sealed-box implementation as the GitHub Secrets API.
    script = """
    const sodium = require('libsodium-wrappers');
    (async () => {
      await sodium.ready;
      const key = Buffer.from(process.argv[1], 'base64');
      const data = require('node:fs').readFileSync(0);
      process.stdout.write(sodium.crypto_box_seal(data, key));
    })().catch(() => process.exit(1));
    """
    return subprocess.run(
        ["node", "-e", script, recipient], cwd=temp / "tools",
        input=json.dumps(result).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        check=True, timeout=20,
    ).stdout


def run():
    questions = os.environ["QUESTIONS"].split(",")
    if not questions or len(set(questions)) != len(questions) or not set(questions) <= {"q6", "q7", "q8"}:
        raise DeploymentError("Choose one or more distinct questions from Q6 to Q8.")
    prefix = os.environ["PREFIX"]
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?", prefix):
        raise DeploymentError("Use a lowercase prefix of at most 59 characters.")
    recipient = os.environ["RECIPIENT"]
    if len(base64.b64decode(recipient, validate=True)) != 32:
        raise DeploymentError("Invalid result encryption key. Start from the deployment page.")
    keys = {q: os.environ.pop(q.upper() + "_ATTEST_KEY", "") for q in ("q6", "q7", "q8")}
    for q in questions:
        if not keys[q]:
            raise DeploymentError(f"Missing {q.upper()}_ATTEST_KEY.")
        deploy(q, f"{prefix}-{q}", True)
    urls = {}
    claim = None
    for q in questions:
        os.environ["ATTEST_KEY"] = keys[q]
        try:
            urls[q], current = deploy(q, f"{prefix}-{q}", False, preview=True)
        finally:
            os.environ.pop("ATTEST_KEY", None)
        if claim and current != claim:
            raise DeploymentError("Wrangler returned different preview accounts. No combined result was issued.")
        claim = current
        print(f"{q.upper()} verified.", flush=True)
    temp = Path(os.environ["RUNNER_TEMP"])
    result = seal({"urls": urls, "claim": claim}, recipient, temp)
    (temp / "preview-result.bin").write_bytes(result)


if __name__ == "__main__":
    try:
        run()
    except DeploymentError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        sys.exit("Preview failed. Check the configuration and Cloudflare availability before retrying.")
