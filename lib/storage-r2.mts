import {reserveMediaOperation} from './media-budget.mts';

export type MediaBindings = {
  bucket: Pick<R2Bucket, 'get' | 'head' | 'put'>;
  budget: Pick<D1Database, 'prepare'>;
};

const MAX_OBJECT_BYTES = 96 * 1024 ** 2;
const KEY = /^(?:(?:temporary|kept)\/)?[a-z0-9:_-]+\/(?:inputs|outputs)\/[a-z0-9-_/.]+$/i;

export async function writeMeteredMedia(
  bindings: MediaBindings,
  key: string,
  body: ArrayBuffer | ReadableStream<Uint8Array>,
  contentType: string,
  bytes: number,
  sha256?: string,
): Promise<void> {
  if (!KEY.test(key) || key.includes('..')) throw new Error('Invalid media storage key.');
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_OBJECT_BYTES ||
      (body instanceof ArrayBuffer && bytes !== body.byteLength)) {
    throw new RangeError('Private media exceeds the permitted output size.');
  }
  await reserveMediaOperation(bindings.budget, {kind: 'put', bytes, key});
  const options = {httpMetadata: {contentType}, storageClass: 'Standard' as const, sha256};
  if (body instanceof ArrayBuffer) {
    await bindings.bucket.put(key, body, options);
    return;
  }
  const transfer = new FixedLengthStream(bytes);
  const abort = new AbortController();
  try {
    await Promise.all([
      bindings.bucket.put(key, transfer.readable, options),
      body.pipeTo(transfer.writable, {signal: abort.signal}),
    ]);
  } finally {
    abort.abort();
  }
}

export async function matchesMeteredMedia(bindings: MediaBindings, key: string, bytes: number, sha256: string) {
  if (!KEY.test(key) || key.includes('..')) return false;
  await reserveMediaOperation(bindings.budget, {kind:'read', count:1});
  const saved=await bindings.bucket.head(key);
  const checksum=saved?.checksums?.sha256;
  return saved?.size===bytes && !!checksum && Array.from(new Uint8Array(checksum),
    value=>value.toString(16).padStart(2,'0')).join('')===sha256;
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ((first !== null && !Number.isSafeInteger(first)) ||
      (last !== null && !Number.isSafeInteger(last))) return null;
  const offset = first ?? Math.max(0, size - (last ?? 0));
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  return end >= offset ? {offset, length: end - offset + 1} : null;
}

export async function readMeteredMedia(
  bindings: MediaBindings,
  key: string,
  rangeHeader: string | null,
): Promise<Response | null> {
  if (!KEY.test(key) || key.includes('..')) return null;
  if (rangeHeader && !/^bytes=(?:\d+-\d*|-\d+)$/.test(rangeHeader)) {
    return new Response(null, {status: 416});
  }
  await reserveMediaOperation(bindings.budget, {kind: 'read', count: rangeHeader ? 2 : 1});

  // Reserve both the metadata and content read up front. The known size lets
  // us answer unsatisfiable ranges without requesting the object body.
  const meta = rangeHeader ? await bindings.bucket.head(key) : null;
  if (rangeHeader && !meta) return null;
  const range = meta && rangeHeader ? byteRange(rangeHeader, meta.size) : null;
  if (meta && !range) {
    return new Response(null, {status: 416, headers: {'Content-Range': 'bytes */' + meta.size}});
  }
  const stored = range ? await bindings.bucket.get(key, {range}) : await bindings.bucket.get(key);
  if (!stored) return null;

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Type': stored.httpMetadata?.contentType ?? 'application/octet-stream',
    'Content-Length': String(range?.length ?? stored.size),
  });
  if (range) {
    headers.set('Content-Range', 'bytes ' + range.offset + '-' + (range.offset + range.length - 1) + '/' + stored.size);
  }
  return new Response(stored.body, {status: range ? 206 : 200, headers});
}
