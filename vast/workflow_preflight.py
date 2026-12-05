"""Reject model/workflow combinations that cannot render correctly.

The GPU wrapper calls this before it submits a graph to ComfyUI, so a bad
frame grid, VAE, CFG scale or sampler costs no GPU time. Rules are deliberately
model-specific: Wan 2.2 14B, Wan 2.2 5B, MiniMax H3, HunyuanVideo 1.5 and
LTX-Video 13B do not share VAE, CFG or acceleration assumptions.
"""

from __future__ import annotations

import re
from typing import Any

H3_FRAMES = (124, 243, 362)
TURBO_LORA = re.compile(r"(turbo|lightx2v|lightning|distill|(?:4|8)[-_ ]?step)", re.I)
MYSTIC_LORA = re.compile(r"(mystic|mmh3)", re.I)
LORA_NODES = {"LoraLoader", "LoraLoaderModelOnly", "LoraLoaderModelOnlyAdvanced"}


def _field(value: Any, key: str, default: Any = None) -> Any:
    if value is None:
        return default
    if isinstance(value, dict):
        return value.get(key, default)
    return getattr(value, key, default)


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _close(left: float | None, right: float) -> bool:
    return left is not None and abs(left - right) < 1e-6


def _nodes(graph: dict[str, Any]) -> list[dict[str, Any]]:
    return [node for node in graph.values() if isinstance(node, dict)]


def _of(graph: dict[str, Any], *kinds: str) -> list[dict[str, Any]]:
    return [node for node in _nodes(graph) if node.get("class_type") in kinds]


def _literal(value: Any) -> str:
    return value if isinstance(value, str) and value and not value.startswith("$") else ""


def _vae_names(graph: dict[str, Any]) -> list[str]:
    return [name for node in _of(graph, "VAELoader")
            if (name := _literal(node.get("inputs", {}).get("vae_name")))]


def _unet_for(graph: dict[str, Any], node_id: Any, seen: set[str] | None = None) -> str:
    """Follow a LoRA's model input back to the UNETLoader that feeds it."""
    seen = seen or set()
    key = str(node_id)
    if key in seen:
        return ""
    seen.add(key)
    node = graph.get(key)
    if not isinstance(node, dict):
        return ""
    if node.get("class_type") in ("UNETLoader", "UnetLoaderGGUF"):
        return _literal(node.get("inputs", {}).get("unet_name"))
    source = node.get("inputs", {}).get("model")
    if isinstance(source, list) and source:
        return _unet_for(graph, source[0], seen)
    return ""


def _active_loras(graph: dict[str, Any], lora_values: dict[str, Any] | None) -> list[tuple[str, str]]:
    active: list[tuple[str, str]] = []
    for node_id, node in graph.items():
        if not isinstance(node, dict) or node.get("class_type") not in LORA_NODES:
            continue
        name = _literal(node.get("inputs", {}).get("lora_name"))
        if name:
            active.append((node_id, name))
    selected = _literal((lora_values or {}).get("$lora_name"))
    if selected:
        for node_id, node in graph.items():
            if not isinstance(node, dict):
                continue
            if node.get("inputs", {}).get("lora_name") == "$lora_name":
                active.append((node_id, selected))
    return active


def _negative_text(graph: dict[str, Any], node: dict[str, Any]) -> str:
    source = node.get("inputs", {}).get("negative")
    if not isinstance(source, list) or not source:
        return ""
    upstream = graph.get(str(source[0]))
    if not isinstance(upstream, dict) or upstream.get("class_type") != "CLIPTextEncode":
        return ""
    return _literal(upstream.get("inputs", {}).get("text"))


def _dedupe(errors: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for error in errors:
        if error not in seen:
            seen.add(error)
            result.append(error)
    return result


def _check_h3(graph: dict[str, Any], mode: str, settings: Any, loras: list[tuple[str, str]]) -> list[str]:
    errors: list[str] = []
    vaes = _vae_names(graph)
    if vaes and not any(name.startswith("minimax_h3_video_vae") for name in vaes):
        errors.append("MiniMax H3 requires the H3 video VAE (minimax_h3_video_vae_*), not " + ", ".join(vaes) + ".")
    for name in vaes:
        if "audio_vae" in name and not name.startswith("minimax_h3_audio_vae"):
            errors.append("MiniMax H3 audio must use minimax_h3_audio_vae_*, not " + name + ".")

    for node in _of(graph, "KSampler", "KSamplerAdvanced"):
        inputs = node.get("inputs", {})
        sampler = inputs.get("sampler_name")
        if isinstance(sampler, str) and sampler != "res_multistep":
            errors.append("MiniMax H3 must use res_multistep, not " + sampler + ".")
        cfg = _number(inputs.get("cfg"))
        if cfg is not None and not _close(cfg, 1):
            errors.append("MiniMax H3 CFG must be 1.0; got " + str(cfg) + ".")
        if _negative_text(graph, node).strip():
            errors.append("MiniMax H3 must not use a negative prompt at CFG 1.")
    for node in _of(graph, "KSamplerSelect"):
        sampler = node.get("inputs", {}).get("sampler_name")
        if isinstance(sampler, str) and sampler != "res_multistep":
            errors.append("MiniMax H3 must use res_multistep, not " + sampler + ".")
    for node in _of(graph, "CFGGuider"):
        cfg = _number(node.get("inputs", {}).get("cfg"))
        if cfg is not None and not _close(cfg, 1):
            errors.append("MiniMax H3 CFG must be 1.0; got " + str(cfg) + ".")
        if _negative_text(graph, node).strip():
            errors.append("MiniMax H3 must not use a negative prompt at CFG 1.")

    if str(_field(settings, "negative", "") or "").strip():
        errors.append("MiniMax H3 must not use a negative prompt at CFG 1.")

    for node in _nodes(graph):
        if node.get("class_type") == "LoraLoader":
            errors.append("MiniMax H3 LoRAs must use LoraLoaderModelOnly; LoraLoader also patches the text encoder.")

    turbo = [name for _, name in loras if TURBO_LORA.search(name)]
    if mode == "fast" and not turbo:
        errors.append("MiniMax H3 Fast requires the official 8-step turbo LoRA.")
    if mode == "quality" and turbo:
        errors.append("MiniMax H3 Quality must not load the turbo LoRA; run 20 steps without it.")

    for node in _of(graph, "BasicScheduler"):
        steps = _number(node.get("inputs", {}).get("steps"))
        if mode == "fast" and steps is not None and not _close(steps, 8):
            errors.append("MiniMax H3 Fast must run 8 steps; got " + str(steps) + ".")
        if mode == "quality" and steps is not None and steps < 20:
            errors.append("MiniMax H3 Quality needs at least 20 steps; got " + str(steps) + ".")
    settings_steps = _number(_field(settings, "steps"))
    if mode == "fast" and settings_steps is not None and not _close(settings_steps, 8):
        errors.append("MiniMax H3 Fast must run 8 steps; got " + str(settings_steps) + ".")
    if mode == "quality" and settings_steps is not None and settings_steps < 20:
        errors.append("MiniMax H3 Quality needs at least 20 steps; got " + str(settings_steps) + ".")

    width, height = _number(_field(settings, "width")), _number(_field(settings, "height"))
    if width is not None and height is not None and (width % 32 or height % 32):
        hint = " 1280x720 is not a valid H3 canvas." if (width, height) == (1280, 720) else ""
        errors.append(f"MiniMax H3 dimensions must be multiples of 32; got {int(width)}x{int(height)}.{hint}")
    fps = _number(_field(settings, "fps"))
    if fps is not None and not _close(fps, 24):
        errors.append("MiniMax H3 runs at 24 FPS; got " + str(int(fps)) + ".")
    frames = _number(_field(settings, "frames"))
    if frames is not None and int(frames) not in H3_FRAMES:
        errors.append("MiniMax H3 frames must be 124, 243, or 362 (17k+5); got " + str(int(frames)) + ".")
    for node in _of(graph, "CreateVideo"):
        fixed_fps = _number(node.get("inputs", {}).get("fps"))
        if fixed_fps is not None and not _close(fixed_fps, 24):
            errors.append("MiniMax H3 video FPS must be 24; got " + str(int(fixed_fps)) + ".")
    return errors


def _wan_expert(name: str) -> str:
    # Official safetensors and the installed GGUF pack use different separators.
    match = re.search(r"(?:^|[_-])(high|low)(?:[_-]|\.)", name.lower())
    return match.group(1) if match else ""


def _check_wan14(graph: dict[str, Any], mode: str, settings: Any, loras: list[tuple[str, str]]) -> list[str]:
    errors: list[str] = []
    unets = [name for node in _of(graph, "UNETLoader", "UnetLoaderGGUF")
             if (name := _literal(node.get("inputs", {}).get("unet_name")))]
    if unets and (not any(_wan_expert(name) == "high" for name in unets) or not any(_wan_expert(name) == "low" for name in unets)):
        errors.append("Wan 2.2 14B needs both the high-noise and low-noise UNET experts.")

    vaes = _vae_names(graph)
    for name in vaes:
        if name != "wan_2.1_vae.safetensors":
            errors.append("Wan 2.2 14B requires wan_2.1_vae.safetensors; got " + name + ". wan2.2_vae belongs to Wan 2.2 5B.")

    # The official LightX2V 4-step recipe explicitly pairs one adapter with
    # each Wan expert. All other active high-noise LoRAs remain rejected.
    official_high = "wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors"
    official_low = "wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors"
    paired_fast = (
        mode == "fast"
        and any(name == official_high and _wan_expert(_unet_for(graph, node_id)) == "high"
                for node_id, name in loras)
        and any(name == official_low and _wan_expert(_unet_for(graph, node_id)) == "low"
                for node_id, name in loras)
    )
    for node_id, name in loras:
        if _wan_expert(_unet_for(graph, node_id)) == "high" and not (
            paired_fast and name == official_high
        ):
            errors.append("Do not apply an active LoRA to the high-noise Wan expert; use the low-noise expert only.")

    turbo = any(TURBO_LORA.search(name) for _, name in loras)
    four_step = any(re.search(r"4[-_ ]?step", name, re.I) for _, name in loras)
    expected_steps = 4 if four_step else 8 if turbo else 30
    expected_cfg = 1.0 if turbo else 3.5
    split = 2 if four_step else 4 if turbo else 15
    requested_steps = _number(_field(settings, "steps"))
    if turbo and requested_steps is not None and not _close(requested_steps, expected_steps):
        errors.append(f"Wan 2.2 14B needs {expected_steps} steps for this adapter; got {int(requested_steps)}.")

    advanced = _of(graph, "KSamplerAdvanced")
    if advanced and len(advanced) < 2:
        errors.append("Wan 2.2 14B needs two KSamplerAdvanced passes, one per expert.")
    high_seen = low_seen = False
    for node in advanced:
        inputs = node.get("inputs", {})
        steps = _number(inputs.get("steps"))
        cfg = _number(inputs.get("cfg"))
        if steps is not None and not _close(steps, expected_steps):
            errors.append(f"Wan 2.2 14B needs {expected_steps} steps; got {int(steps)}.")
        if cfg is not None and not _close(cfg, expected_cfg):
            errors.append(f"Wan 2.2 14B CFG must be {expected_cfg}; got {cfg}.")
        sampler, scheduler = inputs.get("sampler_name"), inputs.get("scheduler")
        if isinstance(sampler, str) and sampler != "euler":
            errors.append("Wan 2.2 14B sampler must be euler; got " + sampler + ".")
        if isinstance(scheduler, str) and scheduler != "simple":
            errors.append("Wan 2.2 14B scheduler must be simple; got " + scheduler + ".")
        noise = inputs.get("add_noise")
        start, end = _number(inputs.get("start_at_step")), _number(inputs.get("end_at_step"))
        leftover = inputs.get("return_with_leftover_noise")
        if noise == "enable":
            high_seen = True
            if start is not None and not _close(start, 0):
                errors.append("Wan 2.2 14B high-noise pass must start at step 0.")
            if end is not None and not _close(end, split):
                errors.append(f"Wan 2.2 14B high-noise pass must end at step {split}.")
            if isinstance(leftover, str) and leftover != "enable":
                errors.append("Wan 2.2 14B high-noise pass must return leftover noise.")
        elif noise == "disable":
            low_seen = True
            if start is not None and not _close(start, split):
                errors.append(f"Wan 2.2 14B low-noise pass must start at step {split}.")
            if end is not None and not _close(end, expected_steps):
                errors.append(f"Wan 2.2 14B low-noise pass must end at step {expected_steps}.")
            if isinstance(leftover, str) and leftover != "disable":
                errors.append("Wan 2.2 14B low-noise pass must not return leftover noise.")
    if advanced and not (high_seen and low_seen):
        errors.append("Wan 2.2 14B needs one high-noise pass and one low-noise pass.")

    for node in _of(graph, "KSampler"):
        inputs = node.get("inputs", {})
        steps, cfg = _number(inputs.get("steps")), _number(inputs.get("cfg"))
        if steps is not None and not _close(steps, expected_steps):
            errors.append(f"Wan 2.2 14B needs {expected_steps} steps; got {int(steps)}.")
        if cfg is not None and not _close(cfg, expected_cfg):
            errors.append(f"Wan 2.2 14B CFG must be {expected_cfg}; got {cfg}.")

    for node in _of(graph, "ModelSamplingSD3"):
        shift = _number(node.get("inputs", {}).get("shift"))
        if shift is not None and not _close(shift, 5):
            errors.append("Wan 2.2 14B ModelSamplingSD3 shift must be 5; got " + str(shift) + ".")

    width, height = _number(_field(settings, "width")), _number(_field(settings, "height"))
    if width is not None and height is not None and (width % 16 or height % 16):
        errors.append(f"Wan 2.2 14B dimensions must be multiples of 16; got {int(width)}x{int(height)}.")
    fps = _number(_field(settings, "fps"))
    if fps is not None and not _close(fps, 16):
        errors.append("Wan 2.2 14B runs at 16 FPS; got " + str(int(fps)) + ".")
    frames = _number(_field(settings, "frames"))
    if frames is not None and not _close(frames, 81):
        errors.append("Wan 2.2 14B native length is 81 frames; got " + str(int(frames)) + ".")
    return errors


def _check_wan5(graph: dict[str, Any], settings: Any) -> list[str]:
    errors: list[str] = []
    for name in _vae_names(graph):
        if name != "wan2.2_vae.safetensors":
            errors.append("Wan 2.2 5B requires wan2.2_vae.safetensors; got " + name + ".")
    for node in _of(graph, "KSampler"):
        inputs = node.get("inputs", {})
        cfg, steps = _number(inputs.get("cfg")), _number(inputs.get("steps"))
        if cfg is not None and not _close(cfg, 5):
            errors.append("Wan 2.2 5B CFG must be 5.0; got " + str(cfg) + ".")
        if steps is not None and not _close(steps, 20):
            errors.append("Wan 2.2 5B needs 20 steps; got " + str(int(steps)) + ".")
        if inputs.get("sampler_name") not in (None, "uni_pc"):
            errors.append("Wan 2.2 5B sampler must be uni_pc; got " + str(inputs.get("sampler_name")) + ".")
        if inputs.get("scheduler") not in (None, "simple"):
            errors.append("Wan 2.2 5B scheduler must be simple; got " + str(inputs.get("scheduler")) + ".")
    for node in _of(graph, "ModelSamplingSD3"):
        shift = _number(node.get("inputs", {}).get("shift"))
        if shift is not None and not _close(shift, 8):
            errors.append("Wan 2.2 5B ModelSamplingSD3 shift must be 8; got " + str(shift) + ".")
    width, height = _number(_field(settings, "width")), _number(_field(settings, "height"))
    if width is not None and height is not None and (width % 32 or height % 32):
        errors.append(f"Wan 2.2 5B dimensions must be multiples of 32; got {int(width)}x{int(height)}.")
    fps = _number(_field(settings, "fps"))
    if fps is not None and not _close(fps, 24):
        errors.append("Wan 2.2 5B runs at 24 FPS; got " + str(int(fps)) + ".")
    frames = _number(_field(settings, "frames"))
    if frames is not None and not _close(frames, 121):
        errors.append("Wan 2.2 5B native length is 121 frames; got " + str(int(frames)) + ".")
    return errors


def _check_hunyuan(graph: dict[str, Any], settings: Any) -> list[str]:
    errors: list[str] = []
    for name in _vae_names(graph):
        if name != "hunyuanvideo15_vae_fp16.safetensors":
            errors.append("HunyuanVideo 1.5 requires hunyuanvideo15_vae_fp16.safetensors; got " + name + ".")
    for node in _of(graph, "CFGGuider"):
        cfg = _number(node.get("inputs", {}).get("cfg"))
        if cfg is not None and not _close(cfg, 1):
            errors.append("HunyuanVideo 1.5 CFG must be 1.0; got " + str(cfg) + ".")
    for node in _of(graph, "BasicScheduler"):
        steps = _number(node.get("inputs", {}).get("steps"))
        if steps is not None and not _close(steps, 50):
            errors.append("HunyuanVideo 1.5 needs 50 steps; got " + str(int(steps)) + ".")
    for node in _of(graph, "KSamplerSelect"):
        sampler = node.get("inputs", {}).get("sampler_name")
        if isinstance(sampler, str) and sampler != "euler":
            errors.append("HunyuanVideo 1.5 sampler must be euler; got " + sampler + ".")
    for node in _of(graph, "ModelSamplingSD3"):
        shift = _number(node.get("inputs", {}).get("shift"))
        if shift is not None and not _close(shift, 7):
            errors.append("HunyuanVideo 1.5 shift must be 7; got " + str(shift) + ".")
    width, height = _number(_field(settings, "width")), _number(_field(settings, "height"))
    if width is not None and height is not None and (width % 16 or height % 16):
        errors.append(f"HunyuanVideo 1.5 dimensions must be multiples of 16; got {int(width)}x{int(height)}.")
    fps = _number(_field(settings, "fps"))
    if fps is not None and not _close(fps, 24):
        errors.append("HunyuanVideo 1.5 runs at 24 FPS; got " + str(int(fps)) + ".")
    frames = _number(_field(settings, "frames"))
    if frames is not None and not _close(frames, 121):
        errors.append("HunyuanVideo 1.5 native length is 121 frames; got " + str(int(frames)) + ".")
    return errors


def _check_ltx(graph: dict[str, Any], settings: Any) -> list[str]:
    errors: list[str] = []
    for node in _of(graph, "KSamplerSelect"):
        sampler = node.get("inputs", {}).get("sampler_name")
        if isinstance(sampler, str) and sampler != "euler_ancestral":
            errors.append("LTX-Video 13B sampler must be euler_ancestral; got " + sampler + ".")
    for node in _of(graph, "ManualSigmas"):
        sigmas = node.get("inputs", {}).get("sigmas")
        if isinstance(sigmas, str) and len([value for value in sigmas.split(",") if value.strip()]) != 9:
            errors.append("LTX-Video 13B fixed schedule must contain 8 steps (9 sigmas).")
    width, height = _number(_field(settings, "width")), _number(_field(settings, "height"))
    if width is not None and height is not None and (width % 32 or height % 32):
        errors.append(f"LTX-Video 13B dimensions must be multiples of 32; got {int(width)}x{int(height)}.")
    fps = _number(_field(settings, "fps"))
    if fps is not None and not _close(fps, 24):
        errors.append("LTX-Video 13B runs at 24 FPS; got " + str(int(fps)) + ".")
    frames = _number(_field(settings, "frames"))
    if frames is not None and ((int(frames) - 1) % 8 or int(frames) != 121):
        errors.append("LTX-Video 13B native length is 121 frames (8k+1); got " + str(int(frames)) + ".")
    return errors


def preflight_errors(graph: dict[str, Any], model: str, mode: str = "quality",
                     settings: Any = None, lora_values: dict[str, Any] | None = None) -> list[str]:
    """Return every reason this graph/settings pair must not be submitted.

    An empty list means the model-specific checks passed. Missing nodes are
    left to ComfyUI readiness checks; this function only rejects combinations
    that are present and known to be wrong.
    """
    if not isinstance(graph, dict) or not graph:
        return ["The workflow is empty."]
    for node in graph.values():
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str) or not isinstance(node.get("inputs"), dict):
            return ["Use an API-format ComfyUI workflow."]

    loras = _active_loras(graph, lora_values)
    if model == "minimax_h3":
        errors = _check_h3(graph, mode, settings, loras)
    elif model == "wan22_14b":
        errors = _check_wan14(graph, mode, settings, loras)
    elif model == "wan22_5b":
        errors = _check_wan5(graph, settings)
    elif model == "hunyuan15":
        errors = _check_hunyuan(graph, settings)
    elif model == "ltx13b":
        errors = _check_ltx(graph, settings)
    else:
        return ["Unknown model profile."]
    return _dedupe(errors)
