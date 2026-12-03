"""Trusted on-disk catalogue for optional named workflows and model-scoped LoRA slots.

Only the operator installs files and edits the catalogue. User input selects IDs, never paths.
"""
import json
import os
import re
from pathlib import Path, PurePosixPath

from fastapi import HTTPException

ID = re.compile(r'^[a-z0-9][a-z0-9_-]{0,63}$')
SAFE_FILENAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*[.]safetensors$", re.I)
ALLOWED_MODELS = {'minimax_h3','wan22_14b','wan22_5b','ltx13b','hunyuan15'}
ALLOWED_MODES = {'fast','quality'}
LORA_NODES = {'LoraLoader','LoraLoaderModelOnly','LoraLoaderModelOnlyAdvanced'}


def fast_only_filename(filename):
    return bool(filename and re.search(r'm3[ _.-]*v1|(?:lightx2v|turbo).*step|step.*(?:lightx2v|turbo)', filename, re.I))


def _modes(entry):
    """Optional per-entry mode scope. Absent means every mode is allowed.

    This is what keeps an accelerated or 'unlocked' LoRA (M3_V1 and friends)
    available in Fast mode only instead of leaking into Quality.
    """
    raw = entry.get('modes')
    if raw is None:
        allowed = set(ALLOWED_MODES)
    elif not isinstance(raw, list) or not raw or len(raw) > 2 or any(m not in ALLOWED_MODES for m in raw):
        raise ValueError('Invalid modes list.')
    else:
        allowed = set(raw)
    return allowed & {'fast'} if fast_only_filename(entry['filename']) else allowed


def read_catalog():
    path = os.environ.get('JOSHBOX_WORKFLOW_CATALOG_PATH', '').strip()
    if not path:
        return {'workflows': [], 'loras': []}
    try:
        data = json.loads(Path(path).read_text())
        workflows, loras = data.get('workflows', []), data.get('loras', [])
        if not isinstance(workflows, list) or not isinstance(loras, list) or len(workflows)>40 or len(loras)>80:
            raise ValueError('Catalogue too large.')
        if len({x['id'] for x in workflows}) != len(workflows) or len({x['id'] for x in loras}) != len(loras):
            raise ValueError('Duplicate catalogue ID.')
        for entry in workflows:
            if (not ID.fullmatch(entry['id']) or entry['model'] not in ALLOWED_MODELS
                or entry['mode'] not in ALLOWED_MODES or not isinstance(entry['name'], str)
                or not 1 <= len(entry['name']) <= 80
                or not (Path(entry['path']).is_absolute() or PurePosixPath(entry['path']).is_absolute())):
                raise ValueError('Invalid workflow entry.')
        for entry in loras:
            if (not ID.fullmatch(entry['id']) or entry['model'] not in ALLOWED_MODELS
                or not SAFE_FILENAME.fullmatch(entry['filename'])
                or not isinstance(entry['name'], str) or not 1 <= len(entry['name']) <= 80):
                raise ValueError('Invalid LoRA entry.')
            _modes(entry)
        return {'workflows': workflows, 'loras': loras}
    except Exception:
        raise HTTPException(503, 'The operator-managed workflow catalogue needs repair.')


def resolve_workflow(catalog, model, mode, workflow_id, default_path):
    if not workflow_id or workflow_id == 'default':
        return default_path
    chosen = next((w for w in catalog['workflows'] if w['id'] == workflow_id), None)
    if not chosen or chosen['model'] != model or chosen['mode'] != mode:
        raise HTTPException(422, 'This workflow is not registered for the selected model and mode.')
    return chosen['path']


def lora_slots(graph):
    # Only an explicit placeholder inside a recognised local ComfyUI loader is editable.
    return any(
        node.get('class_type') in LORA_NODES
        and node.get('inputs', {}).get('lora_name') == '$lora_name'
        and node.get('inputs', {}).get('strength_model') == '$lora_strength'
        for node in graph.values()
    )


def _mode_scoped(catalog, model, mode):
    return [entry for entry in catalog['loras']
            if entry['model'] == model and mode in _modes(entry)]


def assert_workflow_mode(catalog, graph, model, mode):
    """Reject a graph that bakes in a LoRA scoped to a different mode."""
    baked = {node['inputs']['lora_name'] for node in graph.values()
             if node.get('class_type') in LORA_NODES and isinstance(node.get('inputs', {}).get('lora_name'), str)} - {'$lora_name'}
    if any(not SAFE_FILENAME.fullmatch(filename) for filename in baked):
        raise HTTPException(422, 'LoRA loaders require local safetensors files.')
    if mode != 'fast' and any(fast_only_filename(filename) for filename in baked):
        raise HTTPException(422, 'This acceleration LoRA is approved for Fast mode only.')
    for filename in baked:
        registered = [entry for entry in catalog['loras'] if entry['filename'] == filename]
        if registered and not any(entry['model'] == model and mode in _modes(entry) for entry in registered):
            raise HTTPException(422, 'A built-in LoRA is not approved for the selected model and mode.')


def lora_choices(object_info):
    """Every filename any recognised loader currently reports as installed."""
    choices = set()
    for kind in LORA_NODES:
        try:
            raw = object_info[kind]['input']['required']['lora_name'][0]
            if isinstance(raw, list):
                choices.update(raw)
        except (KeyError, TypeError, IndexError):
            pass
    return choices


def resolve_lora(catalog, model, mode, graph, lora_id, strength, installed=None):
    if not lora_id:
        if lora_slots(graph):
            raise HTTPException(422, 'Select an installed LoRA for this workflow.')
        return {}
    if not lora_slots(graph):
        raise HTTPException(422, 'This workflow has no editable LoRA loader. Choose a compatible LoRA workflow.')
    entry = next((l for l in _mode_scoped(catalog, model, mode) if l['id'] == lora_id), None)
    if not entry:
        raise HTTPException(422, 'That LoRA is not approved for this model and mode.')
    if not 0 <= strength <= 2:
        raise HTTPException(422, 'LoRA strength must be between 0 and 2.')
    # The catalogue can go stale when a disk is rebuilt or a file is deleted.
    # Verify against the live loader before building the graph.
    if installed is not None and entry['filename'] not in installed:
        raise HTTPException(422, 'That LoRA is not installed on the GPU. Re-sync the workflow catalogue.')
    return {'$lora_name': entry['filename'], '$lora_strength': strength}


def usable_loras(catalog, model, mode, graph, object_info):
    if not lora_slots(graph):
        return []
    slots = {node['class_type'] for node in graph.values()
             if node['inputs'].get('lora_name') == '$lora_name'}
    common = None
    for kind in slots:
        installed = lora_choices({kind: object_info.get(kind, {})})
        common = installed if common is None else common & installed
    return [{'id': entry['id'], 'name': entry['name']} for entry in _mode_scoped(catalog, model, mode)
            if entry['filename'] in (common or set())]
