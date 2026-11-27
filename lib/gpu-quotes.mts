
export type GpuQuote = {
  provider: 'gcp' | 'vast';
  id: string;
  name: string;
  location: string;
  vramGiB: number;
  ramGiB: number;
  vcpus: number;
  computeUsd: number;
  diskUsd: number | null;
  diskSize: number;
  extraUsd: number | null;
  uploadUsd?: number | null;
  downloadUsd?: number | null;
  hourlyUsd: number | null;
  source: string;
  availability: string;
  reliability: string;
  checkedAt: string;
  target?: boolean;
  quota?: 'pass' | 'blocked' | 'unknown';
};

export function decimal(raw: unknown): number | null {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(\.\d+)?$/.test(raw))) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function skuRate(body: unknown, unit: string) {
  const price = body as { currencyCode?: string; valueType?: string; rate?: {
    unitInfo?: { unit?: string; unitQuantity?: {value?: string} };
    tiers?: { startAmount?: {value?: string}; listPrice?: {currencyCode?: string; units?: string; nanos?: number} }[];
  } };
  const rate = price?.rate;
  const tiers = rate?.tiers;
  const money = tiers?.[0]?.listPrice;
  if (price?.currencyCode !== 'USD' || price.valueType !== 'rate' || rate?.unitInfo?.unit !== unit ||
    decimal(rate.unitInfo.unitQuantity?.value) !== 1 || tiers?.length !== 1 ||
    decimal(tiers[0].startAmount?.value) !== 0 || money?.currencyCode !== 'USD') return null;
  const units = decimal(money.units ?? 0), nanos = decimal(money.nanos ?? 0);
  if (units === null || nanos === null || !Number.isSafeInteger(units) || !Number.isInteger(nanos) || nanos >= 1e9) return null;
  return units + nanos / 1e9;
}

type Quota = {metric?: string; limit?: number; usage?: number};
export function spotQuota(regional: Quota[], global: Quota[], vcpus: number, gpus: number): NonNullable<GpuQuote['quota']> {
  const remaining = (rows: Quota[], metric: string) => {
    const row = rows.find(item => item.metric === metric);
    if (typeof row?.limit !== 'number' || typeof row.usage !== 'number' ||
      !Number.isFinite(row.limit) || !Number.isFinite(row.usage)) return null;
    if (row.limit === 0 && metric !== 'GPUS_ALL_REGIONS') return null;
    return row.limit - row.usage;
  };
  const cpu = remaining(regional, 'PREEMPTIBLE_CPUS');
  const gpu = remaining(regional, 'PREEMPTIBLE_NVIDIA_L4_GPUS');
  const all = remaining(global, 'GPUS_ALL_REGIONS');
  // Google can fall back to standard quota if separate Spot quota was never granted.
  // These values alone cannot establish whether fallback is allowed.
  const checks = [[cpu, vcpus], [gpu, gpus], [all, gpus]] as const;
  if (checks.some(([left, need]) => left !== null && left < need)) return 'blocked';
  return checks.every(([left, need]) => left !== null && left >= need) ? 'pass' : 'unknown';
}

export function vastQuote(offer: Record<string, unknown>, diskSize: number, checkedAt: string): GpuQuote | null {
  const id = decimal(offer.id), vram = decimal(offer.gpu_ram), ram = decimal(offer.cpu_ram);
  const vcpus = decimal(offer.cpu_cores_effective), total = decimal(offer.dph_total);
  const disk = decimal(offer.storage_total_cost), score = decimal(offer.reliability2 ?? offer.reliability);
  if (id === null || offer.rentable !== true || offer.rented !== false || offer.verification !== 'verified' ||
    decimal(offer.num_gpus) !== 1 || typeof offer.gpu_name !== 'string' ||
    vram === null || vram < 23000 || ram === null || ram < 32000 || vcpus === null || vcpus < 4 ||
    total === null || total <= 0 || disk === null || disk > total || score === null || score < 0.95 || score > 1 ||
    (decimal(offer.disk_space) ?? 0) < diskSize) return null;
  return {
    provider: 'vast', id: 'vast-' + id, name: offer.gpu_name,
    location: typeof offer.geolocation === 'string' ? offer.geolocation : 'Location unavailable',
    vramGiB: vram / 1024, ramGiB: ram / 1024, vcpus,
    computeUsd: total - disk, diskUsd: disk, diskSize, extraUsd: null, hourlyUsd: total,
    downloadUsd: decimal(offer.inet_down_cost), uploadUsd: decimal(offer.inet_up_cost),
    source: 'Vast.ai marketplace · on-demand', availability: 'Listed as rentable. Account balance and allocation are unverified.',
    reliability: (score * 100).toFixed(1) + '% host reliability. Startup is subject to host availability.',
    checkedAt,
  };
}
