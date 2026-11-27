"""Check real ComfyUI nodes and loader choices, not only local JSON presence."""
LOADER_KEYS = {'ckpt_name', 'unet_name', 'clip_name', 'clip_name1', 'clip_name2', 'vae_name', 'lora_name'}


def fixed_controls(graph):
    import json
    text = json.dumps(graph)
    fixed = {}
    for key in ('fps', 'steps'):
        if json.dumps('$' + key) in text:
            continue
        values = [n['inputs'][key] for n in graph.values()
                  if key in n['inputs'] and isinstance(n['inputs'][key], (int, float))]
        if key == 'steps' and not values:
            values = [len(n['inputs']['sigmas'].split(',')) - 1 for n in graph.values()
                      if n['class_type'] == 'ManualSigmas' and isinstance(n['inputs'].get('sigmas'), str)]
        if values and len(set(values)) == 1:
            fixed[key] = values[0]
    return fixed


def missing_requirements(graph, object_info):
    missing = []
    if not isinstance(object_info, dict):
        return ['ComfyUI node information unavailable']
    for node in graph.values():
        kind = node['class_type']
        info = object_info.get(kind)
        if not isinstance(info, dict):
            missing.append('Node: ' + kind)
            continue
        groups = info.get('input', {})
        schema = {**groups.get('required', {}), **groups.get('optional', {})}
        for key in groups.get('required', {}):
            if key not in node['inputs']:
                missing.append('Input: ' + kind + '.' + key)
        for key, value in node['inputs'].items():
            if isinstance(value, str) and value.startswith('$'):
                continue
            definition = schema.get(key, [])
            spec = definition[0] if definition else None
            limits = definition[1] if len(definition) > 1 and isinstance(definition[1], dict) else {}
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and isinstance(value[1], int):
                source = graph.get(value[0])
                output = object_info.get(source['class_type'], {}).get('output') if source else None
                if value[1] < 0 or not source or (isinstance(output, list) and value[1] >= len(output)):
                    missing.append('Workflow link: ' + kind + '.' + key)
            elif key in LOADER_KEYS and isinstance(value, str):
                if not isinstance(spec, list) or value not in spec:
                    missing.append('Model file: ' + value)
            elif key != 'image' and isinstance(spec, list) and isinstance(value, str) and value not in spec:
                missing.append('Unsupported option: ' + kind + '.' + key + '=' + value)
            elif spec in ('INT', 'FLOAT') and isinstance(value, (int, float)):
                if (spec == 'INT' and type(value) is not int) or not limits.get('min', float('-inf')) <= value <= limits.get('max', float('inf')):
                    missing.append('Out of range: ' + kind + '.' + key)
    return sorted(set(missing))
