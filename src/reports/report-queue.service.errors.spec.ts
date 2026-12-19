import { InternalServerErrorException } from '@nestjs/common';
import { ReportQueueService } from './report-queue.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('ReportQueueService — resume failure', () => {
  it('maps a failed resume upsert to 500 and never answers a false running state', async () => {
    const upsert = jest
      .fn()
      .mockResolvedValue({ error: { message: 'write failed' } });
    const from = jest.fn((table: string) => {
      if (table !== 'report_queue_pauses') {
        throw new Error(`unexpected table ${table}`);
      }
      return { upsert };
    });
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    const service = new ReportQueueService(factory);

    await expect(service.resume(OWNER)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant-uuid',
        paused: false,
        paused_until: null,
      }),
    );
  });
});
