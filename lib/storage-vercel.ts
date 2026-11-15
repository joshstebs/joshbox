/** Private Vercel Blob storage; every read must be guarded by an owner-scoped job lookup. */
import { get, put, head, del, issueSignedToken, presignUrl } from '@vercel/blob';
import 'server-only';

type Payload = Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>;
const KEY = /^[a-z0-9:_-]+\/(?:inputs|outputs)\/[a-z0-9-_/.]+$/i;

export async function storePrivate(key: string, body: Payload, contentType: string) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) throw new Error('Private media storage is not configured.');
  if (!KEY.test(key) || key.includes('..')) throw new Error('Invalid media storage key.');
  const input = body instanceof Uint8Array ? Buffer.from(body) : body;
  // Blob writes are atomic: an interrupted multipart upload leaves no object,
  // so a truncated file is never published under the final key.
  return await put(key, input, {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType,
    multipart: true,
  });
}

/** Confirms the stored byte count matches what the GPU advertised. */
export async function privateObjectSize(url: string): Promise<number | null> {
  try {
    const meta = await head(url);
    return typeof meta.size === 'number' ? meta.size : null;
  } catch {
    return null;
  }
}

export async function discardPrivate(url: string): Promise<void> {
  try { await del(url); } catch { /* best effort */ }
}

/**
 * Browser-facing private GET URL. The delegation is scoped to one object and
 * one operation, and neither the write token nor the client signing token
 * leaves the server. The resulting URL can be used directly for byte ranges.
 * Treat it as a bearer capability until expiry; don't log or cache it.
 */
export async function signedPrivateMediaUrl(key: string, download = false): Promise<string> {
  if (!KEY.test(key) || key.includes('..')) throw new Error('Invalid media storage key.');
  const validUntil = Date.now() + 10 * 60_000;
  const delegation = await issueSignedToken({
    pathname: key,
    operations: ['get'],
    validUntil,
  });
  const { presignedUrl } = await presignUrl(delegation, {
    pathname: key,
    operation: 'get',
    access: 'private',
    validUntil,
  });
  // Blob supports the standard download query flag. It changes the browser's
  // disposition, not the scope (pathname / operation) of the signed capability.
  if (!download) return presignedUrl;
  const url = new URL(presignedUrl);
  url.searchParams.set('download', '1');
  return url.toString();
}

/**
 * Scoped upload capability for the trusted GPU wrapper. No Blob RW credential
 * needs to be copied onto the VM, and a link cannot write outside this key.
 */
export async function signedPrivateUploadUrl(key: string, contentType: string, maxBytes: number): Promise<string> {
  if (!KEY.test(key) || key.includes('..')) throw new Error('Invalid media storage key.');
  const validUntil = Date.now() + 3 * 60_000;
  const allowedContentTypes = [contentType];
  const delegation = await issueSignedToken({
    pathname: key, operations: ['put'], allowedContentTypes,
    maximumSizeInBytes: maxBytes, validUntil,
  });
  const {presignedUrl} = await presignUrl(delegation, {
    operation: 'put', pathname: key, access: 'private',
    allowedContentTypes, maximumSizeInBytes: maxBytes,
    addRandomSuffix: false, allowOverwrite: true, validUntil,
  });
  return presignedUrl;
}

export async function readPrivate(key: string, range: string | null = null): Promise<Response | null> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) throw new Error('Private media storage is not configured.');
  if (!KEY.test(key) || key.includes('..')) return null;
  if (range && !/^bytes=\d*-\d*$/.test(range)) return new Response(null, { status: 416 });
  const result = await get(key, { access: 'private', useCache: false, headers: range ? { Range: range } : undefined });
  if (!result) return null;
  // The SDK's statusCode type omits ranged responses, so widen it: a 206 still
  // carries the requested slice and must not be turned into an empty body.
  const status = Number(result.statusCode);
  if (status !== 200 && status !== 206) {
    const headers = new Headers();
    const unsatisfied = result.headers?.get('content-range');
    if (status === 416 && unsatisfied) headers.set('Content-Range', unsatisfied);
    return new Response(null, { status, headers });
  }
  const headers = new Headers({
    'Content-Type': result.blob.contentType ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  });
  const contentRange = result.headers?.get('content-range');
  if (contentRange) headers.set('Content-Range', contentRange);
  const contentLength = result.headers?.get('content-length');
  if (contentLength) headers.set('Content-Length', contentLength);
  return new Response(result.stream, { status: status === 206 || contentRange ? 206 : 200, headers });
}
