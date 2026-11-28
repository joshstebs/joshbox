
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


/** Default catalog entries can omit controls provided by the GPU profile. */
export function workflowProfile(capabilities, model, mode, workflowId = 'default') {
  const profile = capabilities?.profiles?.[model]?.[mode];
  if (workflowId === 'default') {
    const option = capabilities?.workflows?.find(
      workflow => workflow.id === 'default' && workflow.model === model && workflow.mode === mode,
    );
    return option ? { ...profile, ...option } : profile;
  }
  return capabilities?.workflows?.find(
    workflow => workflow.id === workflowId && workflow.model === model && workflow.mode === mode,
  );
}

export function workflowSetupHint(profile) {
  const missing = Array.isArray(profile?.missing)
    ? profile.missing.filter(item => typeof item === 'string' && item.trim())
    : [];
  if (!missing.length) return 'This workflow needs setup or installed model files.';
  const summary = missing.slice(0, 3).map(item => item.trim().slice(0, 160)).join(' · ');
  return missing.length > 3 ? summary + ' · +' + (missing.length - 3) + ' more' : summary;
}
