import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from creative_catalog import (
    read_catalog, resolve_workflow, resolve_lora, lora_slots, usable_loras, assert_workflow_mode,
)

GRAPH = {
    '1': {'class_type': 'LoadImage', 'inputs': {'image': '$image'}},
    '2': {'class_type': 'LoraLoaderModelOnly', 'inputs': {
        'model': ['4', 0], 'lora_name': '$lora_name', 'strength_model': '$lora_strength'
    }},
}
CATALOG = {
    'workflows': [{'id': 'h3-pov', 'name': 'H3 POV', 'model': 'minimax_h3',
                   'mode': 'quality', 'path': '/workspace/joshbox-workflows/h3-pov.json'}],
    'loras': [{'id': 'h3-pov-lora', 'name': 'H3 POV', 'model': 'minimax_h3',
               'filename': 'h3-pov.safetensors'}],
}
# M3_V1-class accelerators are Fast-only by operator policy.
FAST_ONLY = {
    'workflows': [],
    'loras': [{'id': 'm3-v1', 'name': 'M3 V1', 'model': 'minimax_h3',
               'filename': 'm3-v1.safetensors', 'modes': ['fast']}],
}


class CatalogTests(unittest.TestCase):
    def test_no_manifest_is_safe_and_empty(self):
        with patch.dict(os.environ, {'JOSHBOX_WORKFLOW_CATALOG_PATH': ''}):
            self.assertEqual(read_catalog(), {'workflows': [], 'loras': []})

    def test_manifest_is_operator_registered_not_user_supplied(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'catalog.json'
            path.write_text(json.dumps(CATALOG))
            with patch.dict(os.environ, {'JOSHBOX_WORKFLOW_CATALOG_PATH': str(path)}):
                catalog = read_catalog()
            self.assertEqual(resolve_workflow(catalog,'minimax_h3','quality','h3-pov','default.json'),
                             '/workspace/joshbox-workflows/h3-pov.json')
            with self.assertRaises(HTTPException):
                resolve_workflow(catalog,'wan22_14b','quality','h3-pov','default.json')
            with self.assertRaises(HTTPException):
                resolve_workflow(catalog,'minimax_h3','quality','../../secrets','default.json')

    def test_only_compatible_existing_lora_is_selectable(self):
        self.assertTrue(lora_slots(GRAPH))
        values = resolve_lora(CATALOG,'minimax_h3','quality',GRAPH,'h3-pov-lora',0.65)
        self.assertEqual(values, {'$lora_name':'h3-pov.safetensors','$lora_strength':0.65})
        with self.assertRaises(HTTPException):
            resolve_lora(CATALOG,'wan22_14b','quality',GRAPH,'h3-pov-lora',1.0)
        with self.assertRaises(HTTPException):
            resolve_lora(CATALOG,'minimax_h3','quality',GRAPH,'unknown',1.0)
        with self.assertRaises(HTTPException):
            resolve_lora(CATALOG,'minimax_h3','quality',GRAPH,'h3-pov-lora',3.0)
        with self.assertRaises(HTTPException):
            resolve_lora(CATALOG,'minimax_h3','quality',GRAPH,'',1.0)

    def test_not_advertised_without_installed_loader_file(self):
        info = {'LoraLoaderModelOnly': {'input': {'required': {'lora_name': [['h3-pov.safetensors']]}}}}
        self.assertEqual(len(usable_loras(CATALOG,'minimax_h3','quality',GRAPH,info)),1)
        self.assertEqual(usable_loras(CATALOG,'wan22_14b','quality',GRAPH,info),[])
        self.assertEqual(usable_loras(CATALOG,'minimax_h3','quality',GRAPH,{}),[])

    def test_fast_only_lora_is_unavailable_in_quality_mode(self):
        self.assertEqual(usable_loras(FAST_ONLY,'minimax_h3','quality',GRAPH,
                                      {'LoraLoaderModelOnly': {'input': {'required': {'lora_name': [['m3-v1.safetensors']]}}}}), [])
        with self.assertRaises(HTTPException):
            resolve_lora(FAST_ONLY,'minimax_h3','quality',GRAPH,'m3-v1',0.5)
        self.assertEqual(resolve_lora(FAST_ONLY,'minimax_h3','fast',GRAPH,'m3-v1',0.5),
                         {'$lora_name':'m3-v1.safetensors','$lora_strength':0.5})

    def test_quality_graph_cannot_bake_a_fast_only_lora(self):
        baked = {**GRAPH, '2': {'class_type': 'LoraLoaderModelOnly', 'inputs': {
            'model': ['4', 0], 'lora_name': 'm3-v1.safetensors', 'strength_model': 1}}}
        with self.assertRaises(HTTPException):
            assert_workflow_mode(FAST_ONLY, baked, 'minimax_h3', 'quality')
        assert_workflow_mode(FAST_ONLY, baked, 'minimax_h3', 'fast')

    def test_baked_pickle_and_cross_family_loras_are_refused(self):
        for filename in ('unknown.ckpt','h3-pov.safetensors'):
            baked = {**GRAPH, '2': {'class_type':'LoraLoaderModelOnly', 'inputs':{'lora_name':filename}}}
            with self.assertRaises(HTTPException):
                assert_workflow_mode(CATALOG,baked,'wan22_14b','quality')

    def test_catalog_rejects_unknown_mode_scope(self):
        bad = {'workflows': [], 'loras': [{'id': 'x', 'name': 'X', 'model': 'minimax_h3',
                                           'filename': 'x.safetensors', 'modes': ['turbo']}]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'catalog.json'
            path.write_text(json.dumps(bad))
            with patch.dict(os.environ, {'JOSHBOX_WORKFLOW_CATALOG_PATH': str(path)}):
                with self.assertRaises(HTTPException):
                    read_catalog()

    def test_stale_catalog_entry_is_refused_when_not_installed(self):
        with self.assertRaises(HTTPException):
            resolve_lora(CATALOG,'minimax_h3','quality',GRAPH,'h3-pov-lora',1.0,
                         installed={'something-else.safetensors'})


if __name__ == '__main__':
    unittest.main()
