"""Offline regression checks for GCP service readiness."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


class GcpReadinessTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(os.environ, PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}")
        self.env.pop("CF_TUNNEL_TOKEN", None)
        self.env.pop("CF_TUNNEL_TOKEN_FILE", None)

    def stub(self, name, body):
        path = self.root / name
        path.write_text("#!/bin/bash\n" + body)
        path.chmod(0o700)

    def run_script(self, name, *args):
        return subprocess.run(
            ["bash", str(SCRIPTS / name), *args],
            env=self.env, capture_output=True, text=True, timeout=10,
        )

    def test_listeners_fail_closed_on_external_bindings_or_missing_inspector(self):
        good = "LISTEN 0 32 127.0.0.1:8080 0.0.0.0:*\nLISTEN 0 32 127.0.0.1:8188 0.0.0.0:*"
        self.stub("ss", 'printf "%s\\n" "$LISTENERS"')
        for phase, listeners, expected in [
            ("ready", good, 0), ("before", good, 1), ("before", "", 0),
            ("ready", "", 1), ("ready", good + "\nLISTEN 0 32 10.1.0.5:8080 *:*", 1),
            ("ready", good + "\nLISTEN 0 32 [::]:8188 *:*", 1),
        ]:
            with self.subTest(phase=phase, listeners=listeners):
                self.env["LISTENERS"] = listeners
                self.assertEqual(self.run_script("gcp_listener_check.sh", phase).returncode, expected)
        self.stub("ss", "exit 1")
        self.assertEqual(self.run_script("gcp_listener_check.sh", "before").returncode, 1)

    def test_missing_wrapper_environment_fails_even_when_health_checks_pass(self):
        self.env["GPU_ENV_FILE"] = str(self.root / "missing.env")
        self.stub("ss", "printf '%s\\n' 'LISTEN 0 32 127.0.0.1:8080 *:*' 'LISTEN 0 32 127.0.0.1:8188 *:*'")
        self.stub("systemctl", "exit 0")
        self.stub("nvidia-smi", "exit 0")
        self.stub("curl", 'case "${*: -1}" in */api/capabilities) printf 401;; *) printf 200;; esac')
        result = self.run_script("gcp_connection_check.sh")
        self.assertEqual(result.returncode, 1)
        self.assertIn("authenticated capabilities not checked", result.stdout)

    def test_wrong_tunnel_token_stops_before_privileged_changes(self):
        import base64
        self.stub("ss", "printf '%s\\n' 'LISTEN 0 32 127.0.0.1:8080 *:*' 'LISTEN 0 32 127.0.0.1:8188 *:*'")
        self.stub("cloudflared", "printf '%s\\n' --token-file")
        self.stub("systemctl", "exit 0")
        self.stub("curl", "exit 0")
        self.stub("sudo", "printf 'unexpected privileged call\\n' >&2; exit 99")
        credential = self.root / "test-token"
        wrong_token = base64.b64encode(b'{"t":"wrong-identity","a":"test-account","s":"only-a-fixture"}').decode()
        credential.write_text(wrong_token)
        credential.chmod(0o600)
        self.env["CF_TUNNEL_TOKEN_FILE"] = str(credential)
        result = self.run_script("gcp_tunnel_service.sh")
        self.assertEqual(result.returncode, 2)
        self.assertIn("Wrong/malformed token", result.stderr)
        self.assertNotIn("unexpected privileged call", result.stderr)
        self.assertNotIn(wrong_token, result.stdout + result.stderr)
