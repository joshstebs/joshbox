"""Offline regression checks for the non-destructive Google Cloud Spot launcher."""
import importlib.util
import pathlib
import unittest
from unittest.mock import patch
MODULE = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "gcp_spot.py"
spec = importlib.util.spec_from_file_location("gcp_spot", MODULE)
gcp = importlib.util.module_from_spec(spec)
import sys
sys.modules[spec.name] = gcp
spec.loader.exec_module(gcp)


class TestGcpSpot(unittest.TestCase):
    def test_48_gib_l4_meets_requirements(self):
        d = {"name":"existing", "status":"RUNNING",
             "machineType":"projects/p/zones/us-central1-c/machineTypes/g2-standard-12"}
        with patch.object(gcp, "ram_mb", return_value=49152):
            vm = gcp.summarize("p", "us-central1-c", d)
        self.assertTrue(vm.meets_minimum)
        self.assertEqual(vm.gpu_gb, 24)
        self.assertFalse(vm.spot)

    def test_32_gib_l4_is_insufficient(self):
        d = {"name":"smaller", "status":"RUNNING", "machineType":"g2-standard-8"}
        with patch.object(gcp, "ram_mb", return_value=32768):
            vm = gcp.summarize("p", "us-central1-c", d)
        self.assertFalse(vm.meets_minimum)

    def test_l4_spot_profile(self):
        d = {"name":"new", "status":"RUNNING", "machineType":"g2-standard-12",
             "scheduling":{"provisioningModel":"SPOT"}}
        with patch.object(gcp, "ram_mb", return_value=49152):
            vm = gcp.summarize("p", "us-central1-c", d)
        self.assertTrue(vm.spot)
        self.assertEqual(vm.gpu_count, 1)

    def test_not_found_is_safe(self):
        with patch.object(gcp, "call", return_value=None):
            self.assertIsNone(gcp.describe("p", "us-central1-c", "joshbox-gcp"))

    def test_provision_refuses_existing_machine(self):
        with patch.object(gcp, "describe", return_value={"name":"joshbox-spot-l4"}), patch.object(gcp, "call") as run:
            with self.assertRaises(RuntimeError):
                gcp.provision("p", "us-central1-c", "joshbox-spot-l4", 200, 2)
        run.assert_not_called()

    def test_create_is_spot_and_auto_stop(self):
        with patch.object(gcp, "describe", return_value=None), patch.object(gcp, "call") as run, patch.object(gcp, "inspect_one",
                                                                                                          return_value=gcp.Vm("spot","RUNNING","g2-standard-12",48,"nvidia-l4",1,24,True)):
            gcp.provision("p","us-central1-c","joshbox-spot-l4",200,2)
        args = run.call_args.args[0]
        self.assertIn("--provisioning-model=SPOT", args)
        self.assertIn("--instance-termination-action=STOP", args)
        self.assertIn("--no-service-account", args)
        self.assertIn("--machine-type=g2-standard-12",args)
        self.assertIn("--boot-disk-size=200GB", args)
        metadata = next(s for s in args if s.startswith("--metadata="))
        self.assertIn("--on-active=2h", metadata)

    def test_start_is_idempotent(self):
        vm = gcp.Vm("existing","RUNNING","g2-standard-12",48,"nvidia-l4",1,24,False)
        with patch.object(gcp, "call") as run:
            gcp.start_vm("p","us-central1-c",vm)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
