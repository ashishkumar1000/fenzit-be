import { InternalServerErrorException, Logger } from '@nestjs/common';
import { FakeDb } from './import-test.fake-db';
import { IMPORT_COMMIT_SCOPE } from './import-commit.types';
import {
  claimImportKey,
  touchImportKey,
  releaseImportKey,
} from './import-commit.replay';

const TENANT = '11111111-aaaa-4aaa-8aaa-111111111111';
const KEY = 'import-key-1';
const HASH = 'hash-1';

function updateAdmin(outcome: 'error' | 'throw') {
  const builder: Record<string, jest.Mock> & { then?: jest.Mock } = {};
  for (const m of ['update', 'eq']) {
    builder[m] = jest.fn(() => builder);
  }
  builder.then = jest.fn(
    (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
      outcome === 'throw'
        ? Promise.reject(new Error('network down')).then(resolve, reject)
        : Promise.resolve({ error: { code: '08006' } }).then(resolve, reject),
  );
  const admin = {
    from: jest.fn((table: string) => {
      if (table !== 'idempotency_log') {
        throw new Error(`unexpected table ${table}`);
      }
      return builder;
    }),
  };
  return admin as never;
}

describe('import commit replay — best-effort failures and malformed claims', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('touchImportKey logs a returned error and never throws', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await expect(
      touchImportKey(updateAdmin('error'), TENANT, KEY, 'token', 123),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to refresh idempotency_log claim'),
    );
  });

  it('touchImportKey logs a rejected refresh and never throws', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await expect(
      touchImportKey(updateAdmin('throw'), TENANT, KEY, 'token', 123),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Failed to refresh idempotency_log claim',
    );
  });

  it('releaseImportKey logs a rejected release and never throws', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    await expect(
      releaseImportKey(updateAdmin('throw'), TENANT, KEY, 'token'),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      'Failed to release idempotency_log claim',
    );
  });

  it('treats an unreadable stored claim as a 500, never as a fresh claim', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const db = new FakeDb();
    db.seed('idempotency_log', {
      id: 'row-1',
      key: KEY,
      tenant_id: TENANT,
      scope: IMPORT_COMMIT_SCOPE,
      response_body: null,
    });

    await expect(
      claimImportKey(db.client() as never, TENANT, KEY, HASH),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('has an unreadable claim'),
    );
  });

  it('maps a network exception on the idempotency read to 500', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const db = new FakeDb();
    db.failNext({ table: 'idempotency_log', op: 'select' }, { throws: 'boom' });

    await expect(
      claimImportKey(db.client() as never, TENANT, KEY, HASH),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to read idempotency_log'),
    );
  });

  it('maps a network exception while taking over a stale claim to 500', async () => {
    const db = new FakeDb();
    db.seed('idempotency_log', {
      id: 'row-1',
      key: KEY,
      tenant_id: TENANT,
      scope: IMPORT_COMMIT_SCOPE,
      response_body: { requestHash: HASH, claimToken: 'old-token' },
      created_at: '2026-01-01T00:00:00Z',
    });
    db.failNext({ table: 'idempotency_log', op: 'update' }, { throws: 'boom' });

    await expect(
      claimImportKey(
        db.client() as never,
        TENANT,
        KEY,
        HASH,
        Date.parse('2026-01-01T01:00:00Z'),
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a network exception while claiming a new key to 500 and writes no rows', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const db = new FakeDb();
    db.failNext({ table: 'idempotency_log', op: 'insert' }, { throws: 'boom' });

    const failure = await claimImportKey(
      db.client() as never,
      TENANT,
      KEY,
      HASH,
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(InternalServerErrorException);
    expect(
      (failure as InternalServerErrorException).getResponse(),
    ).toMatchObject({
      message: 'Failed to check for an earlier import with this request ID',
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to claim idempotency_log'),
    );
    expect(db.rows['customers']).toEqual([]);
    expect(db.rows['import_batches']).toEqual([]);
  });
});
