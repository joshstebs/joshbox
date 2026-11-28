
export const quoteMaxAgeMs = 5 * 60_000;

export function freshQuote(quote, now = Date.now()) {
  const age = now - Date.parse(quote?.checkedAt);
  return Number.isFinite(age) && age >= 0 && age < quoteMaxAgeMs;
}

export const knownHourly = quote => quote.hourlyUsd ?? quote.computeUsd + (quote.diskUsd ?? 0) + (quote.extraUsd ?? 0);

export function estimateGeneration({quote, model, mode, width, height, frames, steps, warm, now}) {
  if (!freshQuote(quote, now) || ![width, height, frames, steps].every(x => Number.isFinite(x) && x > 0)) return null;
  const benchmark = quote.provider === 'gcp' && quote.name.includes('NVIDIA L4') && model === 'minimax_h3' && mode === 'fast';
  const timed = 500 * width * height / (1024 * 576) * frames / 124 * steps / 4;
  const renderMinutes = benchmark ? [Math.max(1, timed * 0.75 / 60), Math.max(2, timed * 1.5 / 60)] : [15, 45];
  const warmupMinutes = warm ? 0 : quote.provider === 'gcp' ? 3 : 8;
  const network = quote.downloadUsd != null && quote.uploadUsd != null
    ? quote.downloadUsd * 0.004 + quote.uploadUsd * 0.020
    : null;
  const rate = knownHourly(quote);
  if (!Number.isFinite(rate) || rate < 0) return null;
  const minutes = renderMinutes.map(render => render + warmupMinutes + 1);
  return {
    cost: minutes.map(total => rate * total / 60 + (network ?? 0)),
    disk: quote.diskUsd == null ? null : minutes.map(total => quote.diskUsd * total / 60),
    renderMinutes, warmupMinutes, network, benchmark,
    partial: quote.hourlyUsd == null || network === null,
  };
}
