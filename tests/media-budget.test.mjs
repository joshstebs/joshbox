import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {MediaBudgetUnavailable, assertMediaWriteCapacity, reserveMediaOperation} from '../lib/media-budget.mts';

function ledger(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../storage/media-budget.sql', import.meta.url), 'utf8'));
  const db = {
    prepare(sql) {
      return {
        async first() { return sqlite.prepare(sql).get() ?? null; },
        bind(bytes, puts, reads, key) {
          return {
            async first() {
              return sqlite.prepare(sql).get({1: bytes, 2: puts, 3: reads, 4: key}) ?? null;
            },
          };
        },
      };
    },
  };
  return {sqlite, db};
}

test('media reservations fail closed while disabled, missing, or unreachable', async t => {
  const {sqlite, db} = ledger(t);
  await assert.rejects(reserveMediaOperation(db, {kind: 'read'}), MediaBudgetUnavailable);
  sqlite.exec('DELETE FROM joshbox_media_budget');
  await assert.rejects(reserveMediaOperation(db, {kind: 'put', bytes: 1, key: 'owner/outputs/one'}), MediaBudgetUnavailable);
  await assert.rejects(reserveMediaOperation({prepare() { throw Error('D1 unavailable'); }}, {kind: 'read'}), MediaBudgetUnavailable);
});

test('concurrent reservations cannot exceed the byte, write, or read budget', async t => {
  const {sqlite, db} = ledger(t);
  sqlite.exec('UPDATE joshbox_media_budget SET enabled=1, max_bytes=9, max_puts=2, max_reads=1, max_daily_ops=10');
  const results = await Promise.allSettled([5, 5, 4].map(bytes => reserveMediaOperation(db, {kind: 'put', bytes, key: 'owner/outputs/one'})));
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  await assert.rejects(reserveMediaOperation(db, {kind: 'put', bytes: 1, key: 'owner/outputs/one'}), MediaBudgetUnavailable);
  await reserveMediaOperation(db, {kind: 'read'});
  await assert.rejects(reserveMediaOperation(db, {kind: 'read'}), MediaBudgetUnavailable);
  const row = sqlite.prepare('SELECT * FROM joshbox_media_budget').get();
  assert.deepEqual([row.reserved_bytes, row.reserved_puts, row.reserved_reads], [9, 2, 1]);
});

test('a new UTC day reopens the D1 reservation allowance while retaining R2 counters', async t => {
  const {sqlite, db} = ledger(t);
  sqlite.exec('UPDATE joshbox_media_budget SET enabled=1, max_reads=2, max_daily_ops=1');
  await reserveMediaOperation(db, {kind: 'read'});
  await assert.rejects(reserveMediaOperation(db, {kind: 'read'}), MediaBudgetUnavailable);
  sqlite.exec("UPDATE joshbox_media_budget SET reserved_day='2000-01-01'");
  await reserveMediaOperation(db, {kind: 'read'});
  await assert.rejects(reserveMediaOperation(db, {kind: 'read'}), MediaBudgetUnavailable);
  assert.equal(sqlite.prepare('SELECT reserved_reads FROM joshbox_media_budget').get().reserved_reads, 2);
});

test('unknown or invalid write sizes cannot reserve a media write', async t => {
  const {db} = ledger(t);
  for (const bytes of [undefined, NaN, Infinity, -1, 0, 1.5]) {
    await assert.rejects(reserveMediaOperation(db, {kind: 'put', bytes, key: 'owner/outputs/one'}), RangeError);
  }
});

test('the fourth save attempt rolls back all quota counters before object storage', async t => {
  const {sqlite, db} = ledger(t);
  sqlite.exec('UPDATE joshbox_media_budget SET enabled=1, max_bytes=99, max_puts=9, max_reads=4, max_daily_ops=20');
  const put = {kind: 'put', bytes: 5, key: 'owner/outputs/one'};
  for (let i = 0; i < 3; i++) await reserveMediaOperation(db, put);
  await assert.rejects(reserveMediaOperation(db, put), MediaBudgetUnavailable);
  await reserveMediaOperation(db, {...put, key: 'owner/outputs/two'});
  const row = sqlite.prepare('SELECT * FROM joshbox_media_budget').get();
  assert.deepEqual([row.reserved_bytes, row.reserved_puts, row.reserved_daily_ops], [20, 4, 8]);
});

test('both underlying reads for a range must fit the budget', async t => {
  const {sqlite, db} = ledger(t);
  sqlite.exec('UPDATE joshbox_media_budget SET enabled=1, max_reads=2, max_daily_ops=10');
  await reserveMediaOperation(db, {kind: 'read'});
  await assert.rejects(reserveMediaOperation(db, {kind: 'read', count: 2}), MediaBudgetUnavailable);
  await reserveMediaOperation(db, {kind: 'read'});
});

test('a closed save budget blocks new submissions without reserving capacity', async t => {
  const {sqlite, db} = ledger(t);
  await assert.rejects(assertMediaWriteCapacity(db), MediaBudgetUnavailable);
  sqlite.exec('UPDATE joshbox_media_budget SET enabled=1, max_bytes=5, max_puts=1, max_daily_ops=2');
  await assertMediaWriteCapacity(db);
  const read = sqlite.prepare('SELECT reserved_puts FROM joshbox_media_budget');
  assert.equal(read.get().reserved_puts, 0);
  await reserveMediaOperation(db, {kind: 'put', bytes: 5, key: 'owner/outputs/one'});
  await assert.rejects(assertMediaWriteCapacity(db), MediaBudgetUnavailable);
  assert.equal(read.get().reserved_puts, 1);
});
