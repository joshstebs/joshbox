import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

SPEC=importlib.util.spec_from_file_location('gpu_emergency_stop',Path(__file__).resolve().parents[1]/'scripts/gpu_emergency_stop.py')
guard=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(guard)


class EmergencyStopTest(unittest.TestCase):
    def test_refuses_a_replaced_instance(self):
        stop=Mock()
        with self.assertRaises(ValueError):
            guard.stop_and_confirm('1', Mock(return_value=('2',False)),stop,wait=Mock())
        stop.assert_not_called()

    def test_waits_for_provider_confirmation_after_lost_stop_reply(self):
        describe=Mock(side_effect=[('1',False),OSError(),('1',True)])
        stop=Mock(side_effect=OSError())
        self.assertTrue(guard.stop_and_confirm('1',describe,stop,wait=Mock()))
        stop.assert_called_once()

    def test_unverified_stop_is_not_success(self):
        self.assertFalse(guard.stop_and_confirm('1',Mock(return_value=('1',False)),Mock(),wait=Mock(),tries=2))

    def test_gcp_requests_only_stop_for_the_verified_target(self):
        args=SimpleNamespace(name='example-vm',zone='us-central1-a',project='fixture-project')
        replies=[SimpleNamespace(stdout=b'{"id":"12","status":"RUNNING"}'),None,
                 SimpleNamespace(stdout=b'{"id":"12","status":"TERMINATED"}')]
        with patch.object(guard.subprocess,'run',side_effect=replies) as run:
            describe,stop=guard.gcp_adapter(args)
            self.assertTrue(guard.stop_and_confirm('12',describe,stop,wait=Mock()))
        calls=[value.args[0] for value in run.call_args_list]
        self.assertEqual([call[3] for call in calls],['describe','stop','describe'])
        self.assertIn('--async',calls[1])
        self.assertTrue(all('--project=fixture-project' in call for call in calls))

    def test_vast_sends_put_stop_and_confirms_with_get(self):
        from unittest.mock import MagicMock

        opener=Mock()
        replies=[b'{"instances":{"id":12,"actual_status":"running"}}',b'{"success":true}',
                 b'{"instances":{"id":12,"actual_status":"stopped"}}']
        opener.open.side_effect=[self.response(body, MagicMock) for body in replies]
        with patch.object(guard,'build_opener',return_value=opener), patch.dict(os.environ,{'VAST_API_KEY':'local-fixture-key'}):
            describe,stop=guard.vast_adapter('12')
            self.assertTrue(guard.stop_and_confirm('12',describe,stop,wait=Mock()))
        requests=[value.args[0] for value in opener.open.call_args_list]
        self.assertEqual([request.method for request in requests],['GET','PUT','GET'])
        self.assertEqual(requests[1].data,b'{"state":"stopped"}')

    @staticmethod
    def response(body, create):
        value=create()
        value.__enter__.return_value.read.return_value=body
        return value
