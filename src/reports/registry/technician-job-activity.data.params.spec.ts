import { BadRequestException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchTechnicianJobActivityData } from './technician-job-activity.data';

describe('fetchTechnicianJobActivityData — params union guard', () => {
  it('refuses payslip-shaped params before any database read', async () => {
    const from = jest.fn();
    await expect(
      fetchTechnicianJobActivityData({
        supabase: { from } as unknown as SupabaseClient,
        tenantId: 'tenant-uuid',
        requestId: 'request-1',
        params: {
          month: '2026-10',
          membershipId: 'membership-uuid',
          payslipId: 'payslip-uuid',
        } as never,
        maxJobs: 10,
        pg: {} as never,
        maxRows: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(from).not.toHaveBeenCalled();
  });
});
