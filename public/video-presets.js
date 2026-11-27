
import models from './video-profiles.json' with {type:'json'};

export const presets = models.map(model => ({
  ...model,
  steps: model.profiles[model.mode].steps,
  fastSteps: model.profiles.fast?.steps ?? model.profiles[model.mode].steps,
}));

export function dimensionsFor(model, aspect, mode) {
  const preset = presets.find(p => p.model === model);
  const [width,height,square] = (preset.profiles[mode] ?? preset.profiles[preset.mode]).canvas;
  return {landscape:[width,height],portrait:[height,width],square:[square,square]}[aspect];
}

export function stepsForMode(preset, mode) {
  return (preset.profiles[mode] ?? preset.profiles[preset.mode]).steps;
}
