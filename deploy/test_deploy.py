"""Offline workflow and API checks. Run with python3 -B deploy/test_deploy.py."""
from contextlib import contextmanager
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError
from zipfile import ZipFile

import launch
import preview
import worker

URL = "https://student-vault.example.workers.dev"


class DeploymentTests(unittest.TestCase):
    def test_browser_bundle(self):
        data = json.loads((worker.ROOT / "public/deploy/bundle.json").read_text())
        self.assertEqual(set(data), {
            ".github/workflows/deploy-preview.yml", "deploy/preview.py", "deploy/worker.py",
            "q6/worker.js", "q7/worker.mjs", "q8/worker.mjs",
            "q6/wrangler.toml.example", "q7/wrangler.toml.example", "q8/wrangler.toml.example",
        })
        for name, content in data.items():
            self.assertEqual(content, (worker.ROOT / name).read_text(), name)

    def test_preview_result_is_sealed(self):
        with TemporaryDirectory() as temp:
            env = {"RUNNER_TEMP": temp, "QUESTIONS": "q6,q8", "PREFIX": "student",
                   "RECIPIENT": "A" * 43 + "=", "Q6_ATTEST_KEY": "mock6", "Q8_ATTEST_KEY": "mock8"}
            claim = "https://dash.cloudflare.com/claim-preview?claimToken=dummy"
            with patch.dict(os.environ, env, clear=True), patch.object(preview, "deploy") as deploy, \
                    patch.object(preview, "seal", return_value=b"sealed") as seal:
                deploy.side_effect = [None, None, (URL, claim), (URL, claim)]
                preview.run()
                self.assertEqual([c.args[2] for c in deploy.call_args_list], [True, True, False, False])
                self.assertEqual(seal.call_args.args[0], {"urls": {"q6": URL, "q8": URL}, "claim": claim})
                self.assertEqual((Path(temp) / "preview-result.bin").read_bytes(), b"sealed")
                self.assertNotIn("ATTEST_KEY", os.environ)

    def test_preview_fails_after_q6_verification(self):
        with TemporaryDirectory() as temp:
            env = {"RUNNER_TEMP": temp, "QUESTIONS": "q6,q7,q8", "PREFIX": "student",
                   "RECIPIENT": "A" * 43 + "=", "Q6_ATTEST_KEY": "mock6",
                   "Q7_ATTEST_KEY": "mock7", "Q8_ATTEST_KEY": "mock8"}
            claim = "https://dash.cloudflare.com/claim-preview?claimToken=private"
            url = "https://student-q6.example.workers.dev"

            def wrangler(command, **options):
                if "--dry-run" in command:
                    return Mock(returncode=0)
                if "student-q6" in command:
                    record = {"type": "deploy", "worker_name": "student-q6", "targets": [url]}
                    Path(options["env"]["WRANGLER_OUTPUT_FILE_PATH"]).write_text(json.dumps(record))
                    return Mock(returncode=0, stdout=f"Claim URL: {claim}")
                return Mock(returncode=1, stdout=(
                    f"Claim URL: {claim}\nA request to the Cloudflare API (/accounts/private-id) failed.\n"
                    "mock7 ::error::private message \x1b[31m[code: 10021]\x1b[0m\n"
                    "- nested [code: 10021]\n"
                ))

            with patch.dict(os.environ, env, clear=True), patch("subprocess.run", side_effect=wrangler) as run, \
                    patch.object(worker, "verify") as verify, patch.object(preview, "seal") as seal:
                with self.assertRaises(worker.DeploymentError) as failure:
                    preview.run()
                self.assertEqual(str(failure.exception),
                                 "Q7 (student-q7) preview deployment: Wrangler failed. Cloudflare error code: 10021.")
                self.assertEqual(run.call_count, 5)
                verify.assert_called_once_with("q6", url, "mock6")
                seal.assert_not_called()
                self.assertNotIn("ATTEST_KEY", os.environ)

    def test_wrangler_failure_diagnostics(self):
        with TemporaryDirectory() as temp, patch.dict(os.environ, {
            "RUNNER_TEMP": temp, "CLOUDFLARE_API_TOKEN": "private-token",
            "CLOUDFLARE_ACCOUNT_ID": "private-id", "ATTEST_KEY": "private-key",
        }, clear=True), patch("subprocess.run") as run:
            run.return_value = Mock(returncode=1, stdout="private-token [code: 10000]\n- private-key [code: 10001]")
            with self.assertRaises(worker.DeploymentError) as failure:
                worker.deploy("q8", "custom-worker", False)
            self.assertEqual(str(failure.exception),
                             "Q8 (custom-worker) deployment: Wrangler failed. Cloudflare error codes: 10000, 10001.")
            self.assertEqual(run.call_args.kwargs["stdout"], subprocess.PIPE)
            self.assertEqual(run.call_args.kwargs["stderr"], subprocess.STDOUT)

            run.return_value.stdout = "HTTP 403 [code: private-id] [code: 1234567890123456] [code: 123abc]"
            with self.assertRaises(worker.DeploymentError) as failure:
                worker.deploy("q7", "", True)
            self.assertEqual(str(failure.exception),
                             "Q7 (ga8-q7-merkle-vault) dry run: Wrangler failed. No Cloudflare error code reported.")

            run.side_effect = subprocess.TimeoutExpired("wrangler", 240, output=b"private-key")
            with self.assertRaisesRegex(worker.DeploymentError, r"Q8 \(custom-worker\) preview deployment: Wrangler timed out"):
                worker.deploy("q8", "custom-worker", False, preview=True)

    def test_missing_q6(self):
        with TemporaryDirectory() as temp, patch.object(worker, "ROOT", Path(temp)):
            root = Path(temp, "q6")
            root.mkdir()
            (root / "wrangler.toml.example").write_text('name="test"\nmain="worker.js"')
            with self.assertRaisesRegex(worker.DeploymentError, "Q6 needs"):
                worker.configuration("q6", "")

    def test_missing_secrets(self):
        with patch.dict(os.environ, {"RUNNER_TEMP": "/tmp"}, clear=True), patch("subprocess.run") as run:
            with self.assertRaisesRegex(worker.DeploymentError, "CLOUDFLARE"):
                worker.deploy("q7", "", False)
            os.environ.update(CLOUDFLARE_API_TOKEN="mock", CLOUDFLARE_ACCOUNT_ID="mock")
            with self.assertRaisesRegex(worker.DeploymentError, "Q7_ATTEST_KEY"):
                worker.deploy("q7", "", False)
            run.assert_not_called()

    def test_deploy_and_verify(self):
        with TemporaryDirectory() as temp:
            env = dict(RUNNER_TEMP=temp, GITHUB_STEP_SUMMARY=temp + "/summary",
                       CLOUDFLARE_ACCOUNT_ID="mock-account", CLOUDFLARE_API_TOKEN="mock-token",
                       ATTEST_KEY="mock-key")

            def wrangler(command, **options):
                self.assertNotIn("mock-key", str(command))
                self.assertNotIn("ATTEST_KEY", options["env"])
                self.assertEqual(json.loads(options["input"]), {"ATTEST_KEY": "mock-key"})
                self.assertEqual(Path(command[-1]).suffix, ".toml")
                record = {"type": "deploy", "worker_name": "student-vault", "targets": [URL]}
                Path(options["env"]["WRANGLER_OUTPUT_FILE_PATH"]).write_text(json.dumps(record))
                return Mock(returncode=0)

            with patch.dict(os.environ, env, clear=True), patch("subprocess.run", side_effect=wrangler), \
                    patch.object(worker, "verify") as verify:
                worker.deploy("q7", "student-vault", False)
                verify.assert_called_once_with("q7", URL, "mock-key")
                self.assertEqual(Path(temp, "verified-url.txt").read_text().strip(), URL)
                summary = Path(temp, "summary").read_text()
                self.assertIn(URL, summary)
                self.assertNotIn("mock-", summary)

    @patch("worker.time.sleep")
    def test_worker_verification(self, sleep):
        for question in ("q6", "q7", "q8"):
            @contextmanager
            def response(req, timeout):
                url = req.full_url if hasattr(req, "full_url") else req
                if hasattr(req, "get_header"):
                    self.assertIn("Mozilla/5.0", req.get_header("User-agent") or "")
                if "/attest?" in url:
                    nonce = url.split("nonce=")[1]
                    payload = {"proof": hmac.new(b"test", nonce.encode(), hashlib.sha256).hexdigest()}
                elif question == "q6":
                    self.assertIn("/state?run_id=verify-", url)
                    payload = {"balances": {}}
                else:
                    self.assertEqual(url, URL + "/")
                    payload = {"ok": True, "service": worker.SERVICES[question]}
                yield Mock(status=200, headers=Mock(get_content_type=lambda: "application/json"),
                           read=lambda n: json.dumps(payload).encode())

            opener = Mock()
            with patch.object(worker, "build_opener", return_value=opener):
                opener.open.side_effect = response
                worker.verify(question, URL, "test")
                with self.assertRaisesRegex(worker.DeploymentError, "Attestation failed"):
                    worker.verify(question, URL, "wrong")
                opener.open.side_effect = URLError("temporary")
                with self.assertRaisesRegex(worker.DeploymentError, "timed out"):
                    worker.verify(question, URL, "test")
        self.assertEqual(sleep.call_count, 18)


class LauncherTests(unittest.TestCase):
    @patch("launch.time.sleep")
    @patch("launch.request")
    def test_dispatch_and_download(self, request, sleep):
        archive = io.BytesIO()
        with ZipFile(archive, "w") as files:
            files.writestr("verified-url.txt", URL)
        request.side_effect = [
            {"workflow_run_id": 73}, {"status": "queued"}, {"status": "in_progress"},
            {"status": "completed", "conclusion": "success"},
            {"artifacts": [{"name": "verified-q7", "id": 41, "expired": False}]}, archive.getvalue(),
        ]
        result = launch.launch("student/vault", "q7", "main", "student-vault", "mock")
        self.assertEqual(result, URL)
        self.assertEqual(request.call_args_list[0].args[2],
                         {"ref": "main", "inputs": {"worker": "q7", "worker_name": "student-vault"},
                          "return_run_details": True})
        self.assertIn("/runs/73", request.call_args_list[1].args[0])
        self.assertIn("/artifacts/41/zip", request.call_args_list[-1].args[0])

    @patch("launch.time.sleep")
    @patch("launch.build_opener")
    def test_retry_reads_only(self, build, sleep):
        opener = build.return_value
        opener.open.side_effect = URLError("network")
        with self.assertRaisesRegex(launch.LaunchError, "status unknown"):
            launch.request(launch.API, "mock", {"ref": "main"})
        self.assertEqual(opener.open.call_count, 1)
        with self.assertRaisesRegex(launch.LaunchError, "unavailable"):
            launch.request(launch.API, "mock")
        self.assertEqual(opener.open.call_count, 4)

    @patch("launch.build_opener")
    def test_redirect_drops_authorization(self, build):
        opener = build.return_value
        response = Mock()
        response.__enter__ = Mock(return_value=Mock(read=lambda n: b"archive"))
        response.__exit__ = Mock(return_value=False)
        redirect = HTTPError(launch.API, 302, "redirect",
                             {"Location": "https://storage.blob.core.windows.net/archive"}, None)
        opener.open.side_effect = [redirect, response]
        self.assertEqual(launch.request(launch.API, "mock", download=True), b"archive")
        self.assertTrue(opener.open.call_args_list[0].args[0].has_header("Authorization"))
        self.assertFalse(opener.open.call_args_list[1].args[0].has_header("Authorization"))

    @patch("launch.request")
    def test_failure_and_timeout(self, request):
        request.side_effect = [{"workflow_run_id": 42}, {"status": "completed", "conclusion": "failure"}]
        with self.assertRaisesRegex(launch.LaunchError, "did not succeed"):
            launch.launch("student/repo", "q8", "main", "", "mock")
        request.side_effect = [{"workflow_run_id": 43}]
        with patch("launch.time.monotonic", side_effect=[0, 721]):
            with self.assertRaisesRegex(launch.LaunchError, "timed out"):
                launch.launch("student/repo", "q8", "main", "", "mock")


if __name__ == "__main__":
    unittest.main()
