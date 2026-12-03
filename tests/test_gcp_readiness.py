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
        path.write_text("#!/bin/bash\n" + body, newline="\n")
        path.chmod(0o700)

    def run_script(self, name, *args):
        command = ["bash", str(SCRIPTS / name), *args]
        if os.name == "nt":
            # Git Bash prepends /mingw64/bin at startup, ahead of our mock
            # directory. Restore mock precedence INSIDE that shell so an
            # "offline" test can never accidentally invoke its real curl.exe.
            command = ["bash", "-c",
                       'export PATH="$(cygpath -u "$1"):$PATH"; shift; source "$@"',
                       "joshbox-offline-test", str(self.root), str(SCRIPTS / name), *args]
        return subprocess.run(
            command,
            env=self.env, capture_output=True, text=True, timeout=10,
        )

    def test_listeners_fail_closed_on_external_bindings_or_missing_inspector(self):
        good = "LISTEN 0 32 127.0.0.1:8080 0.0.0.0:*\nLISTEN 0 32 127.0.0.1:8188 0.0.0.0:*"
        self.stub("ss", 'printf "%s\\n" "$LISTENERS"')
        for phase, listeners, expected in [
            ("ready", good, 0), ("before", good, 1), ("before", "", 0),
            ("ready", "", 1), ("ready", good + "\nLISTEN 0 32 10.1.0.5:8080 *:*", 1),
            ("ready", good + "\nLISTEN 0 32 [::]:8188 *:*", 1),
            # ComfyUI's own default bind: the "before" gate must refuse to reuse it.
            ("before", "LISTEN 0 32 0.0.0.0:8188 *:*", 1),
        ]:
            with self.subTest(phase=phase, listeners=listeners):
                self.env["LISTENERS"] = listeners
                self.assertEqual(self.run_script("gcp_listener_check.sh", phase).returncode, expected)
        # `ss` exiting 0 while writing a diagnostic to stderr gives an empty,
        # unusable table; the gate must not read that as "nothing is listening".
        self.stub("ss", 'printf "Cannot open netlink socket\\n" >&2; exit 0')
        self.assertEqual(self.run_script("gcp_listener_check.sh", "before").returncode, 1)
        self.stub("ss", "exit 1")
        self.assertEqual(self.run_script("gcp_listener_check.sh", "before").returncode, 1)

    def test_competing_tunnel_audit_identifies_roles_without_printing_tokens(self):
        self.stub("pgrep", "printf '12345\\n'")
        self.stub("ps", "printf 'cloudflared tunnel run -t PROCESSSECRET\\n'")
        self.stub(
            "systemctl",
            r'''
case "$1" in
  list-units) printf '%s\n' \
    'joshbox-gcp-tunnel.service loaded active running ours' \
    'cloudflared.service loaded active running legacy' \
    'joshbox-tunnel.service loaded active running older' \
    'cron.service loaded active running cron' ;;
  show)
    case "${*: -1}" in
      cloudflared.service) printf '%s\n' 'ExecStart={ path=/usr/bin/cloudflared ; argv[]=/usr/bin/cloudflared tunnel run --token-file /etc/cloudflared/token ; }' ;;
      joshbox-tunnel.service) printf '%s\n' 'ExecStart={ path=/usr/bin/cloudflared ; argv[]=/usr/bin/cloudflared tunnel run --token SUPERSECRETVALUE -t SHORTOPTIONSECRET ; }' ;;
      *) printf '%s\n' 'ExecStart={ path=/usr/bin/cron ; }' ;;
    esac ;;
  is-enabled) printf 'enabled\n' ;;
  is-active) printf 'active\n' ;;
  *) exit 0 ;;
esac
''',
        )
        result = self.run_script("gcp_tunnel_audit.sh")
        self.assertEqual(result.returncode, 1)
        self.assertIn("COMPETING UNIT cloudflared.service", result.stdout)
        self.assertIn("legacy cloudflared token file", result.stdout)
        # Found by ExecStart, not by unit name.
        self.assertIn("COMPETING UNIT joshbox-tunnel.service", result.stdout)
        self.assertIn("inline token", result.stdout)
        self.assertIn("COMPETING PROCESS pid 12345", result.stdout)
        for secret in ("SUPERSECRETVALUE", "SHORTOPTIONSECRET", "PROCESSSECRET"):
            self.assertNotIn(secret, result.stdout + result.stderr)
        # The audit reports; it must never disable anything itself.
        self.assertNotIn("disable --now unit", result.stdout)

    def test_a_clean_tunnel_audit_passes(self):
        self.stub("pgrep", "exit 1")
        self.stub("ps", "exit 0")
        self.stub(
            "systemctl",
            r'''
case "$1" in
  list-units) printf '%s\n' 'joshbox-gcp-tunnel.service loaded active running ours' 'cron.service loaded active running cron' ;;
  show) printf '%s\n' 'ExecStart={ path=/usr/bin/cron ; }' ;;
  *) exit 0 ;;
esac
''',
        )
        result = self.run_script("gcp_tunnel_audit.sh")
        self.assertEqual(result.returncode, 0)
        self.assertIn("PASS  no competing cloudflared unit or process", result.stdout)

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
