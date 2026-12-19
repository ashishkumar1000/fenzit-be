import { InternalServerErrorException } from '@nestjs/common';
import { ApprovalQueueService } from './approval-queue.service';
import { encodeCursor } from '../common/utils/cursor.util';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function fakeFactory(result: { rows?: unknown[]; error?: unknown }) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const from = jest.fn((table: string) => {
    if (table !== 'jobs') throw new Error(`unexpected table ${table}`);
    const node: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'lt', 'order', 'limit']) {
      node[m] = jest.fn((...args: unknown[]) => {
        calls.push({ method: m, args });
        return node;
      });
    }
    node['or'] = jest.fn((...args: unknown[]) => {
      calls.push({ method: 'or', args });
      return node;
    });
    node['then'] = (
      resolve: (v: unknown) => void,
      reject?: (e: unknown) => void,
    ) =>
      Promise.resolve({
        data: result.error ? null : (result.rows ?? []),
        error: result.error ?? null,
      }).then(resolve, reject);
    return node;
  });
  return {
    factory: { createAdmin: jest.fn(() => ({ from })) },
    calls,
  };
}

describe('ApprovalQueueService — cursor paging and read failure', () => {
  it('applies the keyset cursor filter for the next page', async () => {
    const cursor = encodeCursor(
      '11111111-1111-4111-8111-111111111111',
      '2026-11-10T00:00:00.000Z',
      'approval-queue',
    );
    const { factory, calls } = fakeFactory({ rows: [] });

    await new ApprovalQueueService(factory as never).list(
      OWNER,
      { cursor },
      new Date('2026-11-12T00:00:00Z'),
    );

    const orCall = calls.find((c) => c.method === 'or');
    expect(orCall?.args[0]).toBe(
      'created_at.gt.2026-11-10T00:00:00.000Z,and(created_at.eq.2026-11-10T00:00:00.000Z,id.gt.11111111-1111-4111-8111-111111111111)',
    );
  });

  it('maps a queue query failure to 500', async () => {
    const { factory } = fakeFactory({ error: { message: 'db down' } });
    await expect(
      new ApprovalQueueService(factory as never).list(
        OWNER,
        {},
        new Date('2026-11-12T00:00:00Z'),
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
