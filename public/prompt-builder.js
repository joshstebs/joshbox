export function formatH3Prompt(scene, soundscape, music) {
  const detail = String(scene ?? '').trim();
  if (!detail || /^integrated_multimodal_description:/im.test(detail)) return detail;
  const audio = '\n\noverall_soundscape: ' + (clean(soundscape) || 'N/A') +
    '\n\nnon_diegetic_music: ' + (clean(music) || 'N/A');
  const title = 'integrated_multimodal_description: ' + (/^\[Shot \d+\]/i.test(detail) ? '' : '[Shot 1] ');
  return title + detail + audio;
}

const clean = value => String(value ?? '').trim().replace(/\s+/g, ' ');

export function buildVideoPrompt({subject, action, setting, camera, lighting, style, pace, details, continuity, soundscape, music, format} = {}) {
  const who = clean(subject);
  const doing = clean(action);
  if (!who || !doing) return '';
  const parts = [`${who.replace(/[.!?]+$/, '')} ${doing.replace(/[.!?]+$/, '')}`];
  if (clean(setting)) parts.push(`The scene takes place ${clean(setting).replace(/[.!?]+$/, '')}`);
  for (const value of [camera, lighting, style, pace, details]) if (clean(value)) parts.push(clean(value));
  if (continuity) parts.push('One continuous take from the first frame.');
  const scene = parts.map(p => /[.!?]$/.test(p) ? p : `${p}.`).join(' ');
  if (format !== 'h3') return scene.slice(0, 3000);
  return formatH3Prompt(scene, soundscape, music);
}
