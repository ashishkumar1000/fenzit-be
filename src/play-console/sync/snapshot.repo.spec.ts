import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { SnapshotRepo } from './snapshot.repo';

type Op = [string, unknown[]];

/**
 * A chainable stand-in for the supabase query builder. Every call is recorded
 * in `ops`; awaiting the chain resolves to the canned `result`.
 */
function chain(result: unknown, ops: Op[]) {
  const b: Record<string, unknown> = {};
  for (const m of ['upsert', 'update', 'select', 'eq']) {
    b[m] = (...a: unknown[]) => {
      ops.push([m, a]);
      return b;
    };
  }
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(res, rej);
  return b;
}

/**
 * One `from()` call per queued result, in order. `calls[i]` holds the ops
 * recorded on the i-th `from()` call.
 */
function setup(results: unknown[]) {
  const calls: Op[][] = [];
  const from = jest.fn(() => {
    const ops: Op[] = [];
    calls.push(ops);
    return chain(results.shift(), ops);
  });
  const supabase = { createAdmin: jest.fn(() => ({ from })) };
  const repo = new SnapshotRepo(supabase as never);
  return { repo, calls, from };
}

const NOW = new Date('2026-11-29T10:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const ok = { error: null };
const dbError = { message: 'db down' };

describe('SnapshotRepo', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    // Keep the expected error logs out of the test output.
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('save', () => {
    it('upserts the payload on the kind key and clears the last error', async () => {
      const { repo, calls, from } = setup([ok]);
      await repo.save('tracks', { rows: [1] });

      expect(from).toHaveBeenCalledWith('play_snapshots');
      const [[upsert, [row, options]]] = calls[0];
      expect(upsert).toBe('upsert');
      expect(row).toEqual({
        kind: 'tracks',
        payload: { rows: [1] },
        fetched_at: NOW_ISO,
        last_error: null,
        last_error_at: null,
      });
      expect(options).toEqual({ onConflict: 'kind' });
    });

    it('stamps fetched_at with the time of the save, not a stale value', async () => {
      const { repo, calls } = setup([ok, ok]);
      await repo.save('vitals', 'first');
      jest.setSystemTime(new Date('2026-11-29T11:30:00.000Z'));
      await repo.save('vitals', 'second');

      const later = calls[1][0][1][0] as { fetched_at: string };
      expect(later.fetched_at).toBe('2026-11-29T11:30:00.000Z');
    });

    it('throws when the database rejects the write, so a failed save is never counted as a good sync', async () => {
      const { repo } = setup([{ error: dbError }]);
      await expect(repo.save('issues', [])).rejects.toThrow(
        'Saving issues snapshot failed',
      );
    });
  });

  describe('fail', () => {
    it('updates only last_error and last_error_at, scoped to the kind', async () => {
      const { repo, calls } = setup([
        { data: [{ kind: 'reviews' }], error: null },
      ]);
      await repo.fail('reviews', 'quota exceeded');

      const [update, eq, select] = calls[0];
      expect(update).toEqual([
        'update',
        [{ last_error: 'quota exceeded', last_error_at: NOW_ISO }],
      ]);
      expect(eq).toEqual(['eq', ['kind', 'reviews']]);
      expect(select).toEqual(['select', ['kind']]);
    });

    it('never sends a payload or fetched_at field, so the last good payload is kept', async () => {
      const { repo, calls } = setup([
        { data: [{ kind: 'tracks' }], error: null },
      ]);
      await repo.fail('tracks', 'timeout');

      const [, [updateObject]] = calls[0][0];
      expect(Object.keys(updateObject as object).sort()).toEqual([
        'last_error',
        'last_error_at',
      ]);
      expect(updateObject).not.toHaveProperty('payload');
    });

    it('does not insert a second row when the update found the existing kind', async () => {
      const { repo, from } = setup([
        { data: [{ kind: 'anomalies' }], error: null },
      ]);
      await repo.fail('anomalies', 'boom');
      expect(from).toHaveBeenCalledTimes(1);
    });

    it('inserts a row with a null payload when no row exists yet (first sync failed)', async () => {
      const { repo, calls, from } = setup([{ data: [], error: null }, ok]);
      await repo.fail('vitals', 'network');

      expect(from).toHaveBeenCalledTimes(2);
      const [[upsert, [row, options]]] = calls[1];
      expect(upsert).toBe('upsert');
      expect(row).toEqual({
        kind: 'vitals',
        payload: null,
        fetched_at: NOW_ISO,
        last_error: 'network',
        last_error_at: NOW_ISO,
      });
      expect(options).toEqual({ onConflict: 'kind', ignoreDuplicates: true });
    });

    it('throws when the update errors, and makes no fallback insert', async () => {
      const { repo, from } = setup([{ data: null, error: dbError }]);
      await expect(repo.fail('tracks', 'x')).rejects.toThrow(
        'Recording tracks failure failed',
      );
      expect(from).toHaveBeenCalledTimes(1);
    });

    it('throws when the fallback insert errors after an empty update', async () => {
      const { repo } = setup([{ data: [], error: null }, { error: dbError }]);
      await expect(repo.fail('listing', 'x')).rejects.toThrow(
        'Recording listing failure failed',
      );
    });
  });

  describe('save then fail', () => {
    it('keeps the payload written by save: fail never writes a payload field', async () => {
      const { repo, calls } = setup([
        ok,
        { data: [{ kind: 'tracks' }], error: null },
      ]);
      await repo.save('tracks', { good: true });
      await repo.fail('tracks', 'later failure');

      const savedRow = calls[0][0][1][0] as { payload: unknown };
      expect(savedRow.payload).toEqual({ good: true });

      const failUpdate = calls[1][0][1][0] as Record<string, unknown>;
      expect(failUpdate).not.toHaveProperty('payload');
    });
  });

  describe('readAll', () => {
    const rows = [
      {
        kind: 'tracks',
        payload: { n: 1 },
        fetched_at: NOW_ISO,
        last_error: null,
        last_error_at: null,
      },
    ];

    it('returns the stored rows with the expected columns', async () => {
      const { repo, calls } = setup([{ data: rows, error: null }]);
      await expect(repo.readAll()).resolves.toEqual(rows);
      expect(calls[0][0]).toEqual([
        'select',
        ['kind, payload, fetched_at, last_error, last_error_at'],
      ]);
    });

    it('returns an empty list when the table is genuinely empty', async () => {
      const { repo } = setup([{ data: [], error: null }]);
      await expect(repo.readAll()).resolves.toEqual([]);
    });

    it('throws InternalServerErrorException on a DB error, never an empty list', async () => {
      const { repo } = setup([{ data: null, error: dbError }]);
      const err = await repo.readAll().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect((err as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the Play data',
      });
    });

    it('throws when the DB returns neither data nor an error', async () => {
      const { repo } = setup([{ data: null, error: null }]);
      await expect(repo.readAll()).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });
  });
});
