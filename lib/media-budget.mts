// Each reservation is one atomic SQL statement. A failed or uncertain write
// remains charged. Lifetime counters are never reset by requests.
const RESERVE = `
  UPDATE joshbox_media_budget
  SET reserved_bytes = reserved_bytes + ?1,
      reserved_puts = reserved_puts + ?2,
      reserved_reads = reserved_reads + ?3,
      write_key = ?4,
      reserved_daily_ops = CASE WHEN reserved_day = date('now')
                           THEN reserved_daily_ops + 1 + ?2 ELSE 1 + ?2 END,
      reserved_day = date('now')
  WHERE id = 1 AND enabled = 1
    AND reserved_bytes + ?1 <= max_bytes
    AND reserved_puts + ?2 <= max_puts
    AND reserved_reads + ?3 <= max_reads
    AND CASE WHEN reserved_day = date('now')
        THEN reserved_daily_ops + 1 + ?2 ELSE 1 + ?2 END <= max_daily_ops
  RETURNING id
`;

export class MediaBudgetUnavailable extends Error {
  constructor() {
    super('Private media is paused or has reached its configured usage budget.');
  }
}

export async function reserveMediaOperation(
  db: Pick<D1Database, 'prepare'>,
  operation: { kind: 'put'; bytes: number; key: string } | { kind: 'read'; count?: 1 | 2 },
): Promise<void> {
  const bytes = operation.kind === 'put' ? operation.bytes : 0;
  if (!Number.isSafeInteger(bytes) || (operation.kind === 'put' && bytes <= 0)) {
    throw new RangeError('A media write must declare its positive byte length.');
  }

  await requirePermit(db, RESERVE, [
    bytes,
    operation.kind === 'put' ? 1 : 0,
    operation.kind === 'read' ? operation.count ?? 1 : 0,
    operation.kind === 'put' ? operation.key : null,
  ]);
}

export async function assertMediaWriteCapacity(db: Pick<D1Database, 'prepare'>): Promise<void> {
  await requirePermit(db, `
    SELECT id FROM joshbox_media_budget
    WHERE id = 1 AND enabled = 1
      AND reserved_bytes < max_bytes AND reserved_puts < max_puts
      AND CASE WHEN reserved_day = date('now')
          THEN reserved_daily_ops + 2 ELSE 2 END <= max_daily_ops
  `, []);
}

async function requirePermit(
  db: Pick<D1Database, 'prepare'>,
  sql: string,
  parameters: (number | string | null)[],
): Promise<void> {
  try {
    const stmt = db.prepare(sql);
    const permit = await (parameters.length ? stmt.bind(...parameters) : stmt).first<{ id: number }>();
    if (permit?.id === 1) return;
  } catch {
    // Do not forward SQL details or proceed when the reservation is uncertain.
    throw new MediaBudgetUnavailable();
  }
  throw new MediaBudgetUnavailable();
}
