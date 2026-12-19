import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PoolClient } from 'pg';

const mockPoolCtor = jest.fn();
const mockConnect = jest.fn();
const mockEnd = jest.fn();

jest.mock('pg', () => ({
  Pool: class {
    totalCount = 5;
    idleCount = 3;
    waitingCount = 1;
    constructor(config: unknown) {
      mockPoolCtor(config);
    }
    connect() {
      return mockConnect();
    }
    end() {
      return mockEnd();
    }
  },
}));

import { PgPoolFactory } from './pg-pool.factory';

function config(url = 'postgres://user:pw@db.example:5432/fenzit') {
  const getOrThrow = jest.fn((key: string) => {
    if (key !== 'DATABASE_URL') throw new Error(`unexpected key ${key}`);
    return url;
  });
  return { service: { getOrThrow } as unknown as ConfigService, getOrThrow };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockEnd.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('PgPoolFactory', () => {
  it('fails fast at boot when DATABASE_URL is missing', () => {
    const service = {
      getOrThrow: jest.fn(() => {
        throw new Error('missing DATABASE_URL');
      }),
    } as unknown as ConfigService;
    expect(() => new PgPoolFactory(service)).toThrow('missing DATABASE_URL');
  });

  it('creates a small keepalive pool with SSL and a 10s connect timeout', () => {
    const { service, getOrThrow } = config();
    new PgPoolFactory(service);

    expect(getOrThrow).toHaveBeenCalledWith('DATABASE_URL');
    expect(mockPoolCtor).toHaveBeenCalledWith({
      connectionString: 'postgres://user:pw@db.example:5432/fenzit',
      max: 5,
      ssl: { rejectUnauthorized: false },
      application_name: 'fenzit-be-attendance',
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
  });

  it('commits work inside one transaction and releases the client', async () => {
    const { service } = config();
    const factory = new PgPoolFactory(service);
    const events: string[] = [];
    const client = {
      query: jest.fn(async (sql: string) => {
        events.push(sql);
        return { rows: [] };
      }),
      release: jest.fn(() => events.push('release')),
    };
    mockConnect.mockResolvedValueOnce(client);

    const result = await factory.withTransaction(async (tx) => {
      expect(tx).toBe(client);
      events.push('work');
      return 'done';
    });

    expect(result).toBe('done');
    expect(events).toEqual([
      'BEGIN',
      'SET LOCAL statement_timeout = 10000',
      'SET LOCAL search_path = public',
      'work',
      'COMMIT',
      'release',
    ]);
  });

  it('rolls back and rethrows when the work fails, always releasing', async () => {
    const { service } = config();
    const factory = new PgPoolFactory(service);
    const client = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn(),
    };
    mockConnect.mockResolvedValueOnce(client);
    const failure = new Error('work failed');

    await expect(
      factory.withTransaction(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('logs a failed ROLLBACK and still rethrows the original error', async () => {
    const { service } = config();
    const factory = new PgPoolFactory(service);
    const rollbackFailure = new Error('rollback exploded');
    const client = {
      query: jest.fn(async (sql: string) => {
        if (sql === 'ROLLBACK') throw rollbackFailure;
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    mockConnect.mockResolvedValueOnce(client);
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const failure = new Error('work failed');

    await expect(
      factory.withTransaction(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(errorSpy).toHaveBeenCalledWith(
      'ROLLBACK failed after error:',
      rollbackFailure,
    );
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('releases the client when BEGIN itself fails', async () => {
    const { service } = config();
    const factory = new PgPoolFactory(service);
    const client = {
      query: jest.fn(async (sql: string) => {
        if (sql === 'BEGIN') throw new Error('begin failed');
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    mockConnect.mockResolvedValueOnce(client);

    await expect(factory.withTransaction(async () => 'never')).rejects.toThrow(
      'begin failed',
    );
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('reports pool saturation counters and ends the pool on destroy', async () => {
    const { service } = config();
    const factory = new PgPoolFactory(service);
    const pool = (
      factory as unknown as {
        pool: { totalCount: number; idleCount: number; waitingCount: number };
      }
    ).pool;
    pool.totalCount = 9;
    pool.idleCount = 4;
    pool.waitingCount = 2;

    expect(factory.stats()).toEqual({ total: 9, idle: 4, waiting: 2 });

    await factory.onModuleDestroy();
    expect(mockEnd).toHaveBeenCalledTimes(1);
  });
});
