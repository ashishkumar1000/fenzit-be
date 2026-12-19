import {
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { assertManagerAssignable } from './manager-assignment';

const mockProbe = jest.fn();

jest.mock('./hierarchy', () => ({
  MAX_HIERARCHY_DEPTH: 20,
  probeManagerAssignment: (...args: unknown[]) => mockProbe(...args),
}));

interface ManagerQueryResult {
  rows: Array<{ status: string; disabled: boolean }>;
}

function harness(opts: {
  isOwner?: boolean;
  manager?: ManagerQueryResult['rows'][number] | null;
}) {
  const events: string[] = [];
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('is_owner')) {
      events.push('owner');
      return { rowCount: opts.isOwner ? 1 : 0, rows: [] };
    }
    events.push('manager');
    const rows = opts.manager ? [opts.manager] : [];
    return { rowCount: rows.length, rows };
  });
  return {
    tx: { query } as unknown as PoolClient,
    query,
    events,
  };
}

function probe(over: Partial<ReturnType<typeof defaultProbe>> = {}) {
  mockProbe.mockResolvedValue({ ...defaultProbe(), ...over });
}

function defaultProbe() {
  return { cycle: false, managerAncestors: 0, subtreeDepth: 0 };
}

beforeEach(() => {
  jest.clearAllMocks();
  probe();
});

const ACTIVE = { status: 'active', disabled: false };

describe('assertManagerAssignable', () => {
  it('refuses self-reporting before any lookup', async () => {
    const { tx, query } = harness({ manager: ACTIVE });
    await expect(
      assertManagerAssignable(tx, 'tenant-1', 'u-1', 'u-1'),
    ).rejects.toMatchObject({
      status: 422,
      response: { error_code: 'VALIDATION_ERROR' },
    });
    expect(query).not.toHaveBeenCalled();
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('refuses making the company owner report to anyone', async () => {
    const { tx, query, events } = harness({ isOwner: true, manager: ACTIVE });
    const error = await assertManagerAssignable(
      tx,
      'tenant-1',
      'owner-1',
      'manager-1',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      error_code: 'MEMBER_IS_ADMIN',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['owner']);
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('answers 404 when the manager is not in this company', async () => {
    const { tx, query } = harness({ manager: null });
    const error = await assertManagerAssignable(
      tx,
      'tenant-1',
      'u-1',
      'foreign',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      error_code: 'RESOURCE_NOT_FOUND',
    });
    expect(query.mock.calls[1][1]).toEqual(['foreign', 'tenant-1']);
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'invited', disabled: false }],
    [{ status: 'removed', disabled: false }],
    [{ status: 'deactivated', disabled: false }],
    [{ status: 'active', disabled: true }],
  ])('refuses a non-live or invited manager %j by default', async (manager) => {
    const { tx } = harness({ manager });
    const error = await assertManagerAssignable(
      tx,
      'tenant-1',
      'u-1',
      'm-1',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject(
      {
        error_code: 'MANAGER_NOT_ACTIVE',
      },
    );
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('allows an invited manager only when allowInvited is set (import path)', async () => {
    const { tx } = harness({ manager: { status: 'invited', disabled: false } });
    await expect(
      assertManagerAssignable(tx, 'tenant-1', 'u-1', 'm-1', {
        allowInvited: true,
      }),
    ).resolves.toBeUndefined();
    expect(mockProbe).toHaveBeenCalledWith(tx, 'tenant-1', 'u-1', 'm-1');
  });

  it('refuses a cycle with 409 HIERARCHY_CYCLE', async () => {
    probe({ cycle: true });
    const { tx } = harness({ manager: ACTIVE });
    const error = await assertManagerAssignable(
      tx,
      'tenant-1',
      'u-1',
      'm-1',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      error_code: 'HIERARCHY_CYCLE',
    });
  });

  it('refuses a tree deeper than 20 levels with 409 HIERARCHY_DEPTH', async () => {
    probe({ managerAncestors: 19, subtreeDepth: 0 });
    const { tx } = harness({ manager: ACTIVE });
    const error = await assertManagerAssignable(
      tx,
      'tenant-1',
      'u-1',
      'm-1',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      error_code: 'HIERARCHY_DEPTH',
      message: expect.stringContaining('more than 20 levels deep'),
    });
  });

  it('counts the member subtree when checking depth', async () => {
    probe({ managerAncestors: 10, subtreeDepth: 9 });
    const { tx } = harness({ manager: ACTIVE });
    await expect(
      assertManagerAssignable(tx, 'tenant-1', 'u-1', 'm-1'),
    ).rejects.toMatchObject({
      response: { error_code: 'HIERARCHY_DEPTH' },
    });
  });

  it('allows a tree landing exactly on the depth limit', async () => {
    probe({ managerAncestors: 18, subtreeDepth: 0 });
    const { tx } = harness({ manager: ACTIVE });
    await expect(
      assertManagerAssignable(tx, 'tenant-1', 'u-1', 'm-1'),
    ).resolves.toBeUndefined();
  });
});
