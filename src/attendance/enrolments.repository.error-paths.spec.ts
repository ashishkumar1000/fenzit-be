import { InternalServerErrorException } from '@nestjs/common';
import {
  markOnboarded,
  readAccessState,
  readOffice,
  tenantToday,
} from './enrolments.repository';

function txReturning(rows: unknown[]) {
  return { query: jest.fn().mockResolvedValue({ rows }) } as never;
}

function txThrowing(error: Error) {
  return { query: jest.fn().mockRejectedValue(error) } as never;
}

describe('enrolments repository failure paths', () => {
  describe('tenantToday', () => {
    it.each([
      ['missing row', []],
      ['empty value', [{ today: '' }]],
      ['non-date shape', [{ today: 'not-a-date' }]],
    ])('rejects the tenant date on %s', async (_label, rows) => {
      const error = await tenantToday(txReturning(rows), 'tenant-1').catch(
        (e: InternalServerErrorException) => e,
      );

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getStatus()).toBe(500);
      expect(
        (error as InternalServerErrorException).getResponse(),
      ).toMatchObject({ message: 'Failed to resolve tenant date' });
    });

    it('returns the tenant-local date from attendance_today', async () => {
      const tx = txReturning([{ today: '2026-10-02' }]);

      await expect(tenantToday(tx, 'tenant-1')).resolves.toBe('2026-10-02');
      expect(tx.query).toHaveBeenCalledWith(
        expect.stringContaining('attendance_today'),
        ['tenant-1'],
      );
    });
  });

  describe('readOffice', () => {
    it('throws a PT404 error carrying the office-not-found hint when missing', async () => {
      const error = await readOffice(
        txReturning([]),
        'tenant-1',
        'office-1',
      ).catch((e: Error & { code?: string; hint?: string }) => e);

      expect(error.message).toBe(
        'office office-1 not found in tenant tenant-1',
      );
      expect(error.code).toBe('PT404');
      expect(error.hint).toBe('ATTENDANCE_OFFICE_NOT_FOUND');
      expect(error).not.toBeInstanceOf(InternalServerErrorException);
    });

    it('returns the office row when found in the tenant', async () => {
      const office = { id: 'office-1', name: 'HQ', archived_at: null };

      await expect(
        readOffice(txReturning([office]), 'tenant-1', 'office-1'),
      ).resolves.toEqual(office);
    });
  });

  describe('readAccessState', () => {
    it('fails loud with a 500 when the view returns no row', async () => {
      const error = await readAccessState(
        txReturning([]),
        'tenant-1',
        'user-1',
      ).catch((e: InternalServerErrorException) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getStatus()).toBe(500);
      expect(
        (error as InternalServerErrorException).getResponse(),
      ).toMatchObject({ message: 'Failed to read access state' });
    });

    it('normalises pg Date timestamps to ISO strings and null onboarded_at', async () => {
      const row = {
        user_id: 'user-1',
        tenant_id: 'tenant-1',
        attendance_enabled: true,
        access_state: 'active',
        attendance_start_date: '2026-10-01',
        attendance_ended_on: null,
        enabled_at: new Date('2026-10-01T00:00:00.000Z'),
        onboarded_at: null,
        office_id: 'office-1',
        office_name: 'HQ',
      };

      const result = await readAccessState(
        txReturning([row]),
        'tenant-1',
        'user-1',
      );

      expect(result.enabled_at).toBe('2026-10-01T00:00:00.000Z');
      expect(result.onboarded_at).toBeNull();
    });
  });

  describe('markOnboarded', () => {
    it('maps an upsert failure to a 500 and never reads back', async () => {
      const select = jest.fn();
      const admin = {
        from: jest.fn(() => ({
          upsert: jest.fn().mockResolvedValue({ error: { message: 'down' } }),
          select,
        })),
      };

      const error = await markOnboarded(
        admin as never,
        'tenant-1',
        'user-1',
      ).catch((e: InternalServerErrorException) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect(
        (error as InternalServerErrorException).getResponse(),
      ).toMatchObject({ message: 'Failed to record onboarding' });
      expect(select).not.toHaveBeenCalled();
    });

    it.each([
      ['a read error', { data: null, error: { message: 'read failed' } }],
      ['a missing row', { data: null, error: null }],
    ])('maps %s on the read-back to a 500', async (_label, result) => {
      const single = jest.fn().mockResolvedValue(result);
      const admin = {
        from: jest.fn(() => ({
          upsert: jest.fn().mockResolvedValue({ error: null }),
          select: jest.fn(() => ({
            eq: jest.fn(() => ({ single })),
          })),
        })),
      };

      await expect(
        markOnboarded(admin as never, 'tenant-1', 'user-1'),
      ).rejects.toMatchObject({
        status: 500,
        response: expect.objectContaining({
          message: 'Failed to record onboarding',
        }),
      });
    });

    it('returns the stored onboarded_at timestamp on success', async () => {
      const admin = {
        from: jest.fn(() => ({
          upsert: jest.fn().mockResolvedValue({ error: null }),
          select: jest.fn(() => ({
            eq: jest.fn(() => ({
              single: jest.fn().mockResolvedValue({
                data: { onboarded_at: '2026-10-02T00:00:00.000Z' },
                error: null,
              }),
            })),
          })),
        })),
      };

      await expect(
        markOnboarded(admin as never, 'tenant-1', 'user-1'),
      ).resolves.toBe('2026-10-02T00:00:00.000Z');
    });
  });
});
