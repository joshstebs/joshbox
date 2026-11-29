import json
import unittest
from pathlib import Path

from workflow_preflight import preflight_errors

ROOT = Path(__file__).resolve().parent.parent


def graph(name):
    return json.loads((ROOT / "workflows" / name).read_text())


def settings(**overrides):
    values = {
        "width": 1344, "height": 768, "frames": 124, "fps": 24, "steps": 20,
        "negative": "",
    }
    values.update(overrides)
    return values


class PreflightTests(unittest.TestCase):
    def test_wan_gguf_experts_keep_the_same_adapter_checks(self):
        data=graph('wan22-14b-fast.json')
        for node in data.values():
            if node['class_type']=='UNETLoader':
                high='high_noise' in node['inputs']['unet_name']
                node['class_type']='UnetLoaderGGUF'
                node['inputs']={'unet_name':'wan22-i2v-a14b-'+('high' if high else 'low')+'-q4-k-s.gguf'}
        config=settings(width=1024,height=576,frames=81,fps=16,steps=4)
        self.assertEqual(preflight_errors(data,'wan22_14b','fast',config),[])
        for node in data.values():
            if node['class_type']=='LoraLoaderModelOnly' and 'high_noise' in node['inputs']['lora_name']:
                node['inputs']['lora_name']='unverified_high_noise_lora.safetensors'
        self.assertTrue(any('high-noise' in e for e in preflight_errors(data,'wan22_14b','fast',config)))

    def test_every_bundled_graph_passes_its_native_settings(self):
        cases = [
            ("minimax-h3-fast.json", "minimax_h3", "fast", settings(steps=8)),
            ("minimax-h3-quality.json", "minimax_h3", "quality", settings()),
            ("wan22-14b-quality.json", "wan22_14b", "quality",
             settings(width=1280, height=720, frames=81, fps=16, steps=30)),
            ("wan22-5b-quality.json", "wan22_5b", "quality",
             settings(width=1280, height=704, frames=121, fps=24, steps=20)),
            ("hunyuan15-quality.json", "hunyuan15", "quality",
             settings(width=1280, height=720, frames=121, fps=24, steps=50)),
            ("ltx13b-fast.json", "ltx13b", "fast",
             settings(width=768, height=512, frames=121, fps=24, steps=8)),
        ]
        for name, model, mode, values in cases:
            with self.subTest(name=name):
                self.assertEqual(preflight_errors(graph(name), model, mode, values), [])

    def test_h3_rejects_wrong_frame_rate_and_count(self):
        for values, needle in [
            (settings(fps=16), "24 FPS"),
            (settings(frames=120), "124, 243, or 362"),
            (settings(width=1280, height=720), "multiples of 32"),
        ]:
            with self.subTest(values=values):
                errors = preflight_errors(graph("minimax-h3-quality.json"), "minimax_h3", "quality", values)
                self.assertTrue(any(needle in error for error in errors), errors)

    def test_h3_rejects_wrong_sampler_cfg_vae_and_negative(self):
        sampler = graph("minimax-h3-quality.json")
        sampler["17"]["inputs"]["sampler_name"] = "euler_ancestral"
        self.assertTrue(any("res_multistep" in error for error in
                            preflight_errors(sampler, "minimax_h3", "quality", settings())))

        cfg_graph = graph("minimax-h3-quality.json")
        cfg_graph["999"] = {"class_type": "CFGGuider", "inputs": {
            "model": ["6", 0], "positive": ["104", 0], "negative": ["104", 1], "cfg": 5,
        }}
        self.assertTrue(any("CFG must be 1.0" in error for error in
                            preflight_errors(cfg_graph, "minimax_h3", "quality", settings())))

        vae = graph("minimax-h3-quality.json")
        vae["11"]["inputs"]["vae_name"] = "wan_2.1_vae.safetensors"
        self.assertTrue(any("H3 video VAE" in error for error in
                            preflight_errors(vae, "minimax_h3", "quality", settings())))

        self.assertTrue(any("negative prompt" in error for error in
                            preflight_errors(graph("minimax-h3-quality.json"), "minimax_h3",
                                             "quality", settings(negative="bad anatomy"))))

    def test_h3_rejects_text_encoder_lora_patch(self):
        patched = graph("minimax-h3-quality.json")
        patched["999"] = {"class_type": "LoraLoader", "inputs": {
            "model": ["6", 0], "clip": ["13", 0],
            "lora_name": "MysticXXX_MMH3-V5.safetensors",
            "strength_model": 0.5, "strength_clip": 0.5,
        }}
        self.assertTrue(any("LoraLoaderModelOnly" in error for error in
                            preflight_errors(patched, "minimax_h3", "quality", settings())))

    def test_h3_quality_rejects_turbo_and_fast_requires_it(self):
        quality = graph("minimax-h3-quality.json")
        quality["121"] = {"class_type": "LoraLoaderModelOnly", "inputs": {
            "model": ["6", 0],
            "lora_name": "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
            "strength_model": 1,
        }}
        self.assertTrue(any("must not load the turbo" in error for error in
                            preflight_errors(quality, "minimax_h3", "quality", settings())))
        self.assertTrue(any("requires the official 8-step turbo" in error for error in
                            preflight_errors(graph("minimax-h3-quality.json"), "minimax_h3", "fast",
                                             settings(steps=8))))

    def test_wan14_rejects_5b_vae_wrong_cfg_rate_length_and_split(self):
        cases = []
        vae = graph("wan22-14b-quality.json")
        vae["90"]["inputs"]["vae_name"] = "wan2.2_vae.safetensors"
        cases.append((vae, settings(width=1280, height=720, frames=81, fps=16, steps=30), "wan_2.1_vae"))
        cfg_graph = graph("wan22-14b-quality.json")
        cfg_graph["86"]["inputs"]["cfg"] = 1
        cases.append((cfg_graph, settings(width=1280, height=720, frames=81, fps=16, steps=30), "CFG must be 3.5"))
        cases.append((graph("wan22-14b-quality.json"),
                      settings(width=1280, height=720, frames=81, fps=24, steps=30), "16 FPS"))
        cases.append((graph("wan22-14b-quality.json"),
                      settings(width=1280, height=720, frames=121, fps=16, steps=30), "81 frames"))
        split = graph("wan22-14b-quality.json")
        split["86"]["inputs"]["end_at_step"] = 10
        cases.append((split, settings(width=1280, height=720, frames=81, fps=16, steps=30), "end at step 15"))
        for fixture, values, needle in cases:
            with self.subTest(needle=needle):
                errors = preflight_errors(fixture, "wan22_14b", "quality", values)
                self.assertTrue(any(needle in error for error in errors), errors)

    def test_official_wan14_fast_pair_is_allowed_but_rogue_high_noise_lora_is_not(self):
        fast = graph("wan22-14b-fast.json")
        inputs = settings(width=1024, height=576, frames=81, fps=16, steps=4)
        self.assertEqual(preflight_errors(fast, "wan22_14b", "fast", inputs), [])
        tampered = json.loads(json.dumps(fast))
        tampered["201"]["inputs"]["lora_name"] = "unapproved-high-noise.safetensors"
        errors = preflight_errors(tampered, "wan22_14b", "fast", inputs)
        self.assertTrue(any("high-noise" in error for error in errors), errors)

    def test_wan14_rejects_high_noise_lora_and_checks_turbo_recipe(self):
        high = graph("wan22-14b-quality.json")
        high["999"] = {"class_type": "LoraLoaderModelOnly", "inputs": {
            "model": ["95", 0], "lora_name": "style-low.safetensors", "strength_model": 0.6,
        }}
        self.assertTrue(any("high-noise" in error for error in
                            preflight_errors(high, "wan22_14b", "quality",
                                             settings(width=1280, height=720, frames=81, fps=16, steps=30))))
        turbo = graph("wan22-14b-quality.json")
        turbo["999"] = {"class_type": "LoraLoaderModelOnly", "inputs": {
            "model": ["96", 0], "lora_name": "wan_lightning_4step.safetensors", "strength_model": 0.8,
        }}
        errors = preflight_errors(turbo, "wan22_14b", "quality",
                                  settings(width=1280, height=720, frames=81, fps=16, steps=30))
        self.assertTrue(any("needs 4 steps" in error for error in errors), errors)
        self.assertTrue(any("CFG must be 1.0" in error for error in errors), errors)

    def test_wan5_rejects_wrong_vae_rate_and_length(self):
        vae = graph("wan22-5b-quality.json")
        vae["39"]["inputs"]["vae_name"] = "wan_2.1_vae.safetensors"
        self.assertTrue(any("wan2.2_vae" in error for error in
                            preflight_errors(vae, "wan22_5b", "quality",
                                             settings(width=1280, height=704, frames=121, fps=24, steps=20))))
        self.assertTrue(any("24 FPS" in error for error in
                            preflight_errors(graph("wan22-5b-quality.json"), "wan22_5b", "quality",
                                             settings(width=1280, height=704, frames=121, fps=16, steps=20))))
        self.assertTrue(any("121 frames" in error for error in
                            preflight_errors(graph("wan22-5b-quality.json"), "wan22_5b", "quality",
                                             settings(width=1280, height=704, frames=81, fps=24, steps=20))))

    def test_hunyuan_and_ltx_reject_wrong_sampler_and_frames(self):
        hunyuan = graph("hunyuan15-quality.json")
        hunyuan["129"]["inputs"]["cfg"] = 2
        self.assertTrue(any("CFG must be 1.0" in error for error in
                            preflight_errors(hunyuan, "hunyuan15", "quality",
                                             settings(width=1280, height=720, frames=121, fps=24, steps=50))))
        ltx = graph("ltx13b-fast.json")
        ltx["73"]["inputs"]["sampler_name"] = "euler"
        self.assertTrue(any("euler_ancestral" in error for error in
                            preflight_errors(ltx, "ltx13b", "fast",
                                             settings(width=768, height=512, frames=121, fps=24, steps=8))))
        self.assertTrue(any("121 frames" in error for error in
                            preflight_errors(graph("ltx13b-fast.json"), "ltx13b", "fast",
                                             settings(width=768, height=512, frames=124, fps=24, steps=8))))

    def test_unknown_model_is_rejected(self):
        self.assertEqual(preflight_errors(graph("minimax-h3-quality.json"), "other", "quality", settings()),
                         ["Unknown model profile."])


if __name__ == "__main__":
    unittest.main()
