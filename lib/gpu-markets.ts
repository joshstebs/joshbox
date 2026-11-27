
import {gcpReadContext, gpuStatus} from './cloud-gpu';
import {decimal, skuRate, spotQuota, vastQuote, type GpuQuote} from './gpu-quotes.mts';

// Google SKU group: Spot Preemptible G2 VMs. Only these regional prices are mapped.
const regions: Record<string, [string, string, string]> = {
  'us-central1': ['59A6-9C49-BDDB', 'BF80-650A-78E6', 'AEC2-3D5C-61BF'],
  'northamerica-northeast2': ['6D73-6417-A3F5', 'D2B6-BCA4-373C', '720B-1B77-CE57'],
  'us-east4': ['55E2-9EB8-778F', 'CE56-B589-1E68', 'E548-B46D-71CD'],
};
const defaultZones = ['us-central1-a', 'northamerica-northeast2-a'];
const defaultShapes = ['g2-standard-12', 'g2-standard-16'];
const singleL4 = /^g2-standard-(4|8|12|16|32)$/;
const tail = (value: unknown) => typeof value === 'string' ? value.split('/').pop() ?? '' : '';
const regionOf = (zone: string) => zone.slice(0, -2);
const timeout = () => ({cache: 'no-store' as const, redirect: 'error' as const, signal: AbortSignal.timeout(6500)});

async function providerJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, {...init, ...timeout()});
  if (!response.ok) throw new Error('Provider lookup failed.');
  return await response.json() as T;
}

async function gcpRate(sku: string | undefined, unit: string, key: string, disk = false) {
  if (!sku || !/^[0-9A-F]{4}(?:-[0-9A-F]{4}){2}$/.test(sku)) return null;
  const body = await providerJson<unknown>(
    'https://cloudbilling.googleapis.com/v1beta/skus/' + sku + '/price?currencyCode=USD',
    {headers: {'x-goog-api-key': key}},
  ).catch(() => null);
  return skuRate(body, unit) ?? (disk ? diskMonthlyRate(body) : null);
}

function diskMonthlyRate(body: unknown) {
  const monthly = skuRate(body, 'GiBy.mo');
  return monthly === null ? null : monthly / 730;
}

type Instance = {name?: string; machineType?: string; status?: string; scheduling?: {provisioningModel?: string};
  disks?: {source?: string; diskSizeGb?: string; type?: string}[]};
type Disk = {sizeGb?: string; type?: string};
type Machine = {name?: string; guestCpus?: number; memoryMb?: number; accelerators?: {guestAcceleratorCount?: number; guestAcceleratorType?: string}[]};
type Quotas = {quotas?: {metric?: string; limit?: number; usage?: number}[]};

export async function googleQuotes(request: Request, onlyTarget = false) {
  const context = await gcpReadContext(request);
  const key = process.env.GCP_BILLING_API_KEY;
  if (!context || !key) return {offers: [], message: 'Configure Google Cloud read access and a Pricing API key.'};
  const {zone, name, read} = context;
  const instance = await read<Instance>('zones/' + zone + '/instances/' + name).catch(() => null);
  const targetShape = tail(instance?.machineType);
  const diskSkus: Record<string, string> = JSON.parse(process.env.GCP_DISK_PRICE_SKUS || '{}');
  const attachments = instance?.disks ?? [];
  const disks = await Promise.all(attachments.map(async attachment => {
    const path = attachment.source?.match(/\/(zones|regions)\/([a-z0-9-]+)\/disks\/([a-z0-9-]+)$/)?.[0].slice(1);
    if (attachment.type !== 'PERSISTENT' || !path) return null;
    const disk = await read<Disk>(path).catch(() => null);
    const size = decimal(disk?.sizeGb);
    const diskType = tail(disk?.type);
    const skuKey = regionOf(zone) + '/' + diskType;
    const sku = /^pd-(standard|balanced|ssd)$/.test(diskType) && Object.hasOwn(diskSkus, skuKey) ? diskSkus[skuKey] : undefined;
    const rate = await gcpRate(sku, 'GiBy.h', key, true);
    return size !== null && size > 0 && rate !== null ? {size, charge: size * rate} : null;
  }));
  const diskUsd = disks.length && disks.every(d => d !== null) ? disks.reduce((sum, d) => sum + (d?.charge ?? 0), 0) : null;
  const diskSize = disks.reduce((sum, d, i) => sum + (d?.size ?? decimal(attachments[i].diskSizeGb) ?? 0), 0);
  const extraUsd = decimal(process.env.GCP_OTHER_HOURLY_USD);
  const egress = decimal(process.env.GCP_QUOTE_EGRESS_USD_PER_GB);
  const global = read<Quotas>('').catch(() => null);
  const zones = onlyTarget ? [zone] : [...new Set([zone, ...defaultZones])];
  const checkedAt = new Date().toISOString();
  const offers = (await Promise.all(zones.map(async candidateZone => {
    const region = regionOf(candidateZone);
    const skus = regions[region];
    if (!skus) return [];
    const shapes = candidateZone === zone && singleL4.test(targetShape)
      ? (onlyTarget ? [targetShape] : [...new Set([targetShape, ...defaultShapes])])
      : (onlyTarget ? [] : defaultShapes);
    if (!shapes.length) return [];
    const [regionQuota, projectQuota, cpu, ram, gpu] = await Promise.all([
      read<Quotas>('regions/' + region).catch(() => null),
      global,
      gcpRate(skus[0], 'h', key), gcpRate(skus[1], 'GiBy.h', key), gcpRate(skus[2], 'h', key),
    ]);
    if (cpu === null || ram === null || gpu === null || gpu <= 0) return [];
    return await Promise.all(shapes.map(async shape => {
      const machine = await read<Machine>('zones/' + candidateZone + '/machineTypes/' + shape).catch(() => null);
      if (!machine || machine.name !== shape || !machine.guestCpus || !machine.memoryMb ||
        machine.accelerators?.length !== 1 || machine.accelerators[0].guestAcceleratorCount !== 1 ||
        tail(machine.accelerators[0].guestAcceleratorType) !== 'nvidia-l4') return null;
      const target = candidateZone === zone && shape === targetShape && instance?.scheduling?.provisioningModel === 'SPOT';
      const ramGiB = machine.memoryMb / 1024;
      const computeUsd = cpu * machine.guestCpus + ram * ramGiB + gpu;
      const quota = spotQuota(regionQuota?.quotas ?? [], projectQuota?.quotas ?? [], machine.guestCpus, 1);
      const offer: GpuQuote = {
        provider: 'gcp', id: 'gcp-' + candidateZone + '-' + shape, name: shape + ' · NVIDIA L4',
        location: candidateZone, vramGiB: 24, ramGiB, vcpus: machine.guestCpus, computeUsd, diskUsd, diskSize,
        extraUsd, uploadUsd: egress, downloadUsd: egress===null?null:0, hourlyUsd: diskUsd !== null && extraUsd !== null ? computeUsd + diskUsd + extraUsd : null,
        source: 'Google Cloud public Spot SKU prices',
        availability: target && instance?.status === 'RUNNING' ? 'Configured VM running.' :
          (quota === 'pass' ? 'Spot CPU and GPU quotas pass.' : quota === 'blocked' ? 'A required quota is exhausted.' : 'Spot quota could not be verified.') +
          ' Zonal stock is confirmed only by allocation.',
        reliability: 'Spot can be preempted. Google supplies no startup probability.',
        checkedAt, target, quota,
      };
      return offer;
    }));
  }))).flat().filter(offer => offer !== null);
  return {offers, message: offers.length ? '' : 'Google Cloud did not return usable regional prices and machine details.'};
}

export async function vastQuotes() {
  const key = process.env.VAST_MARKET_API_KEY;
  if (!key) return {offers: [], message: 'Configure a search-only Vast.ai API key.'};
  const diskSize = decimal(process.env.VAST_QUOTE_DISK_GB) ?? 160;
  const checkedAt = new Date().toISOString();
  const body = await providerJson<{offers?: Record<string, unknown>[]}>('https://console.vast.ai/api/v0/bundles/', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      type: 'ondemand', limit: 12, order: [['dph_total', 'asc']], allocated_storage: diskSize,
      verified: {eq: true}, rentable: {eq: true}, rented: {eq: false}, num_gpus: {eq: 1},
      gpu_ram: {gte: 23000}, cpu_ram: {gte: 32000}, disk_space: {gte: diskSize}, reliability: {gte: 0.95}, duration: {gte: 5400},
    }),
  });
  if (!Array.isArray(body.offers)) throw new Error('Vast.ai returned no offer list.');
  const offers = body.offers.map(item => item && typeof item === 'object' ? vastQuote(item, diskSize, checkedAt) : null).filter(offer => offer !== null).slice(0, 5);
  return {offers, message: offers.length ? '' : 'No matching verified Vast.ai offers were returned.'};
}

export async function gpuComparison(request: Request) {
  const [gcp, vast, existingVast] = await Promise.all([
    googleQuotes(request).catch(() => ({offers: [], message: 'Google Cloud prices or quota are temporarily unavailable.'})),
    vastQuotes().catch(() => ({offers: [], message: 'Vast.ai marketplace is temporarily unavailable.'})),
    gpuStatus('vast', request).catch(() => null),
  ]);
  const currentVast = existingVast?.hourlyUsd != null ? {
    hourlyUsd: existingVast.hourlyUsd, checkedAt: new Date().toISOString(),
    running: existingVast.status.toLowerCase() === 'running',
    diskUsd: existingVast.diskUsd ?? null, diskSize: existingVast.diskSize ?? null,
    uploadUsd: existingVast.uploadUsd ?? null, downloadUsd: existingVast.downloadUsd ?? null,
  } : null;
  const offers = [...gcp.offers, ...vast.offers].sort((a, b) =>
    (a.hourlyUsd ?? a.computeUsd) - (b.hourlyUsd ?? b.computeUsd));
  return {offers, notices: {gcp: gcp.message, vast: vast.message}, currentVast};
}
