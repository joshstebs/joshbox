import {AsyncLocalStorage} from 'node:async_hooks';
import {assertMediaWriteCapacity, MediaBudgetUnavailable} from './media-budget.mts';
import * as legacy from './storage-vercel';
import {readMeteredMedia, writeMeteredMedia, type MediaBindings} from './storage-r2.mts';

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

export async function storePrivate(
  key: string,
  body: ArrayBuffer | ReadableStream<Uint8Array>,
  contentType: string,
  expectedBytes?: number,
  verifyLegacySize = false,
) {
  const metered = mediaBindings();
  if (metered) {
    const size = expectedBytes ?? (body instanceof ArrayBuffer ? body.byteLength : NaN);
    await writeMeteredMedia(metered, key, body, contentType, size);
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

export function readPrivate(key: string, range: string | null) {
  const metered = mediaBindings();
  if (metered) return readMeteredMedia(metered, key, range);
  return legacy.readPrivate(key, range);
}
