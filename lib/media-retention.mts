/** Pure deletion planner. Never touches inputs, model files or saved workflows. */
export type MediaRow = {
  id: string; userId: string; status: string;
  createdAt: number; updatedAt: number; media: string;
};
export type StoredMedia = { key?: string; keep?: boolean; [key: string]: unknown };

export function retentionDays(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 3;
  const days = Number(value);
  return Number.isSafeInteger(days) && days >= 1 && days <= 30 ? days : 3;
}

/** If anything looks malformed, refuse deletion of the entire job. */
export function cleanupPlan(row: MediaRow, now: number, days: number):
  { keys: string[]; remaining: StoredMedia[] } | null {
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  if (row.status !== 'complete' || row.createdAt >= cutoff || row.updatedAt >= cutoff) return null;
  let media: unknown;
  try { media = JSON.parse(row.media); } catch { return null; }
  if (!Array.isArray(media) || media.length === 0 || media.length > 8) return null;
  const prefix = row.userId + '/outputs/' + row.id + '/';
  const keys: string[] = [];
  const remaining: StoredMedia[] = [];
  for (const object of media) {
    if (!object || typeof object !== 'object') return null;
    const item = object as StoredMedia;
    if (typeof item.key !== 'string' ||
        !item.key.startsWith(prefix) ||
        !/^[0-7]\.(?:mp4|webm|png|jpg|jpeg|webp|gif)$/i.test(item.key.slice(prefix.length))) return null;
    if (item.keep === true) remaining.push(item);
    else keys.push(item.key);
  }
  return keys.length ? { keys, remaining } : null;
}
