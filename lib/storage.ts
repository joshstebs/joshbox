import {AsyncLocalStorage} from 'node:async_hooks';
import {assertMediaWriteCapacity, MediaBudgetUnavailable} from './media-budget.mts';
import * as legacy from './storage-vercel';
import {matchesMeteredMedia, readMeteredMedia, writeMeteredMedia, type MediaBindings} from './storage-r2.mts';

const media = new AsyncLocalStorage<MediaBindings>();

export function withMeteredMedia<T>(bindings: MediaBindings, run: () => T): T {
  return media.run(bindings, run);
}

function mediaBindings() {
  const metered = media.getStore();
  if (!metered && process.env.JOSHBOX_RUNTIME_MODE === 'metered') throw new MediaBudgetUnavailable();
  return metered;
}

export function privateMediaBackend() {
  return mediaBindings() ? 'r2' : 'blob';
}

export async function checkPrivateMediaWritable() {
  const metered = mediaBindings();
  if (metered) await assertMediaWriteCapacity(metered.budget);
}

export async function privateMediaUsage() {
  const metered=mediaBindings();
  if(!metered)return null;
  const row=await metered.budget.prepare(`
    SELECT enabled,max_bytes AS maxBytes,reserved_bytes AS reservedBytes,
           max_puts AS maxWrites,reserved_puts AS reservedWrites,
           max_reads AS maxReads,reserved_reads AS reservedReads
    FROM joshbox_media_budget WHERE id=1
  `).first<{enabled:number;maxBytes:number;reservedBytes:number;maxWrites:number;reservedWrites:number;maxReads:number;reservedReads:number}>();
  return row?{...row,enabled:row.enabled===1,basis:'cumulative-reservations'}:null;
}

export async function storePrivate(
  key: string,
  body: ArrayBuffer | ReadableStream<Uint8Array>,
  contentType: string,
  expectedBytes?: number,
  verifyLegacySize = false,
  sha256?: string,
) {
  const metered = mediaBindings();
  if (metered) {
    const size = expectedBytes ?? (body instanceof ArrayBuffer ? body.byteLength : NaN);
    await writeMeteredMedia(metered, key, body, contentType, size, sha256);
    return;
  }

  const result = await legacy.storePrivate(key, body, contentType);
  if (!verifyLegacySize || expectedBytes === undefined) return;
  const size = await legacy.privateObjectSize(result.url);
  if (size !== null && size !== expectedBytes) {
    await legacy.discardPrivate(result.url);
    throw new Error('The archived media was incomplete.');
  }
}

export async function matchesPrivateMedia(key: string, bytes: number, sha256: string) {
  const metered=mediaBindings();
  return metered ? matchesMeteredMedia(metered,key,bytes,sha256) : false;
}

export function readPrivate(key: string, range: string | null) {
  const metered = mediaBindings();
  if (metered) return readMeteredMedia(metered, key, range);
  return legacy.readPrivate(key, range);
}

// Existing gallery entries used no retention prefix. New R2 video objects
// share a temporary prefix so a lifecycle rule can exclude kept and legacy media.
export function ownsOutputKey(key: unknown, user: string, job: string) {
  const folder=user+'/outputs/'+job+'/';
  return typeof key==='string' && ['', 'temporary/', 'kept/'].some(prefix=>key.startsWith(prefix+folder));
}

export function keepMediaEnabled() {
  return process.env.JOSHBOX_KEEP_MEDIA==='true' && privateMediaBackend()==='r2';
}
