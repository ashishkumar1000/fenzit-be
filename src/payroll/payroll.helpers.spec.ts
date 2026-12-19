import { ErrorCode } from '../common/enums/error-code.enum';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';

/**
 * Payroll helpers contract: requireTenant refuses a company-less caller with
 * 400, error helpers carry the pinned codes, and writeAuditRow never throws —
 * an actorless entry is skipped with a warning, and a resolved error or a
 * rejected rpc is logged without undoing the caller's change.
 */
describe('payroll helpers', () => {
  it('requireTenant returns the tenant or refuses a caller with none', () => {
    expect(requireTenant({ tenantId: 'tenant-1' } as never)).toBe('tenant-1');
    expect(() => requireTenant({ tenantId: null } as never)).toThrow();
    try {
      requireTenant({ tenantId: null } as never);
    } catch (e) {
      expect(e).toMatchObject({
        status: 400,
        response: { error_code: ErrorCode.VALIDATION_ERROR },
      });
    }
  });

  it('builds the pinned internal and validation error bodies', () => {
    expect(internalError('boom')).toMatchObject({
      status: 500,
      response: {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'boom',
      },
    });
    expect(validationError('bad')).toMatchObject({
      status: 422,
      response: { error_code: ErrorCode.VALIDATION_ERROR, message: 'bad' },
    });
  });

  it('skips an actorless audit entry with a warning and never calls rpc', async () => {
    const rpc = jest.fn();
    const logger = { warn: jest.fn(), error: jest.fn() };
    await writeAuditRow({ rpc } as never, logger as never, 'test label', {
      actorId: null,
      tenantId: 'tenant-1',
      action: 'payroll.test',
      targetUser: null,
      details: {},
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'No actor for the test label audit entry — skipping',
      { action: 'payroll.test' },
    );
  });

  it('logs a resolved audit error without throwing', async () => {
    const rpc = jest.fn().mockResolvedValue({
      error: { code: '42501', message: 'permission denied' },
    });
    const logger = { warn: jest.fn(), error: jest.fn() };
    await expect(
      writeAuditRow({ rpc } as never, logger as never, 'test label', {
        actorId: 'user-1',
        tenantId: 'tenant-1',
        action: 'payroll.test',
        targetUser: 'u2',
        details: { x: 1 },
      }),
    ).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith('write_audit_row', {
      p_actor: 'user-1',
      p_action: 'payroll.test',
      p_tenant_id: 'tenant-1',
      p_target_user: 'u2',
      p_details: { x: 1 },
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to write the test label audit entry:',
      { error: { code: '42501', message: 'permission denied' } },
    );
  });

  it('logs a rejected audit rpc without throwing', async () => {
    const rejection = new Error('network');
    const rpc = jest.fn().mockRejectedValue(rejection);
    const logger = { warn: jest.fn(), error: jest.fn() };
    await expect(
      writeAuditRow({ rpc } as never, logger as never, 'test label', {
        actorId: 'user-1',
        tenantId: 'tenant-1',
        action: 'payroll.test',
        targetUser: null,
        details: {},
      }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to write the test label audit entry:',
      { error: rejection },
    );
  });
});
