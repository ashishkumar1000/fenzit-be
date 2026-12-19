import { InternalServerErrorException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../enums/error-code.enum';
import { insertAuditRows, insertCompanyAuditRows } from './audit-rows';

function harness() {
  const query = jest.fn();
  const logger = { error: jest.fn() };
  return {
    tx: { query } as unknown as PoolClient,
    query,
    logger,
  };
}

const ENTRY = {
  actorUserId: 'actor-1',
  tenantId: 'tenant-1',
  action: 'promote_member',
  targetUserIds: ['u-1', 'u-2'],
  details: { role: 'manager' },
};

const expectSaveFailure = (err: unknown) => {
  expect(err).toBeInstanceOf(InternalServerErrorException);
  expect((err as InternalServerErrorException).getResponse()).toEqual({
    error_code: ErrorCode.INTERNAL_SERVER_ERROR,
    message: 'We could not save this change. Please try again.',
  });
};

describe('insertAuditRows', () => {
  it('does nothing when there are no target users', async () => {
    const { tx, query, logger } = harness();
    await insertAuditRows(tx, logger, { ...ENTRY, targetUserIds: [] });
    expect(query).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(['   ', 'x'.repeat(81)])(
    'refuses a blank or oversized action (%j) before querying',
    async (action) => {
      const { tx, query, logger } = harness();
      const error = await insertAuditRows(tx, logger, {
        ...ENTRY,
        action,
      }).catch((err: unknown) => err);
      expectSaveFailure(error);
      expect(logger.error).toHaveBeenCalledWith(
        'Refusing a blank or oversized audit action',
        { action },
      );
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('inserts one trimmed-action statement with the details as JSON and resolves on full row count', async () => {
    const { tx, query, logger } = harness();
    query.mockResolvedValue({ rowCount: 2 });

    await insertAuditRows(tx, logger, {
      ...ENTRY,
      action: '  promote_member  ',
    });

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('insert into public.audit_log');
    expect(params).toEqual([
      'actor-1',
      'tenant-1',
      'promote_member',
      ['u-1', 'u-2'],
      JSON.stringify({ role: 'manager' }),
    ]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('accepts an exactly 80-character action', async () => {
    const { tx, query, logger } = harness();
    query.mockResolvedValue({ rowCount: 2 });
    await insertAuditRows(tx, logger, { ...ENTRY, action: 'a'.repeat(80) });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('refuses a partial write when rowCount does not match the targets', async () => {
    const { tx, query, logger } = harness();
    query.mockResolvedValue({ rowCount: 1 });

    const error = await insertAuditRows(tx, logger, ENTRY).catch(
      (err: unknown) => err,
    );

    expectSaveFailure(error);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to write the membership audit rows',
      { action: 'promote_member', expected: 2, written: 1 },
    );
  });
});

describe('insertCompanyAuditRows', () => {
  const COMPANY_ENTRY = {
    actorUserId: 'actor-1',
    tenantId: 'tenant-1',
    action: 'update_company_defaults',
    details: { tracking: true },
  };

  it.each(['', 'x'.repeat(81)])(
    'refuses a blank or oversized action (%j)',
    async (action) => {
      const { tx, query, logger } = harness();
      const error = await insertCompanyAuditRows(tx, logger, {
        ...COMPANY_ENTRY,
        action,
      }).catch((err: unknown) => err);
      expectSaveFailure(error);
      expect(logger.error).toHaveBeenCalledWith(
        'Refusing a blank or oversized audit action',
        { action },
      );
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('inserts a single company-scope audit row with null target', async () => {
    const { tx, query, logger } = harness();
    query.mockResolvedValue({ rowCount: 1 });

    await insertCompanyAuditRows(tx, logger, COMPANY_ENTRY);

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([
      'actor-1',
      'tenant-1',
      'update_company_defaults',
      JSON.stringify({ tracking: true }),
    ]);
    expect(sql).toContain('null, $4::jsonb');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('refuses a missing company audit row (rowCount 0)', async () => {
    const { tx, query, logger } = harness();
    query.mockResolvedValue({ rowCount: 0 });

    const error = await insertCompanyAuditRows(tx, logger, COMPANY_ENTRY).catch(
      (err: unknown) => err,
    );

    expectSaveFailure(error);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to write the company audit row',
      { action: 'update_company_defaults', written: 0 },
    );
  });
});
