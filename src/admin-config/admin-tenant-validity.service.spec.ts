import {
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { AdminTenantValidityService } from './admin-tenant-validity.service';

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_ID = '11111111-1111-4111-8111-111111111111';

/**
 * A fake `tenants` table for the two statements setValidity issues: the
 * trial-window read and the update. Records every update patch so the test can
 * pin whether `trial_ends_at` moved with `validity_until`.
 */
function makeService(
  opts: {
    trialEndsAt?: string | null;
    readError?: unknown;
    updateError?: unknown;
    updatedRow?: { id: string; validity_until: string } | null;
  } = {},
) {
  const updates: Array<Record<string, unknown>> = [];
  const trialEndsAt = opts.trialEndsAt ?? null;

  const from = jest.fn((table: string) => {
    if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
    return {
      select: () => ({
        eq: () => ({
          maybeSingle: () =>
            Promise.resolve(
              opts.readError
                ? { data: null, error: opts.readError }
                : {
                    data: { id: TENANT_ID, trial_ends_at: trialEndsAt },
                    error: null,
                  },
            ),
        }),
      }),
      update: (patch: Record<string, unknown>) => {
        updates.push(patch);
        return {
          eq: () => ({
            select: () => ({
              maybeSingle: () =>
                Promise.resolve(
                  opts.updateError
                    ? { data: null, error: opts.updateError }
                    : {
                        data:
                          opts.updatedRow === undefined
                            ? {
                                id: TENANT_ID,
                                validity_until: patch.validity_until,
                              }
                            : opts.updatedRow,
                        error: null,
                      },
                ),
            }),
          }),
        };
      },
    };
  });

  const factory = {
    createAdmin: jest.fn().mockReturnValue({ from }),
  } as unknown as SupabaseClientFactory;
  return { service: new AdminTenantValidityService(factory), updates };
}

describe('AdminTenantValidityService — trial window follows an extension', () => {
  it('moves trial_ends_at with validity_until while the trial is still open', async () => {
    const { service, updates } = makeService({
      trialEndsAt: '2027-06-01T00:00:00.000Z',
    });
    const validUntil = '2027-08-01T00:00:00.000Z';

    const result = await service.setValidity(ACTOR_ID, TENANT_ID, validUntil);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      validity_until: validUntil,
      trial_ends_at: validUntil,
    });
    expect(typeof updates[0].updated_at).toBe('string');
    expect(result).toEqual({ tenantId: TENANT_ID, validUntil });
  });

  it('leaves trial_ends_at alone once the trial window has passed', async () => {
    const { service, updates } = makeService({
      trialEndsAt: '2020-01-01T00:00:00.000Z',
    });
    const validUntil = '2027-08-01T00:00:00.000Z';

    await service.setValidity(ACTOR_ID, TENANT_ID, validUntil);

    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('trial_ends_at');
    expect(updates[0].validity_until).toBe(validUntil);
  });

  it('rejects an unreadable date before touching the company', async () => {
    const { service, updates } = makeService();

    await expect(
      service.setValidity(ACTOR_ID, TENANT_ID, 'not-a-date'),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(updates).toHaveLength(0);
  });

  it('never truncates an open trial when staff shorten the plan', async () => {
    // The trial end only ever moves FORWARD with the plan: a staff member
    // shortening validity must not leave the banner promising a trial that
    // outlives the plan.
    const trialEndsAt = '2027-06-01T00:00:00.000Z';
    const { service, updates } = makeService({ trialEndsAt });

    const result = await service.setValidity(
      ACTOR_ID,
      TENANT_ID,
      '2027-01-01T00:00:00.000Z',
    );

    expect(updates[0]).not.toHaveProperty('trial_ends_at');
    expect(result).toEqual({
      tenantId: TENANT_ID,
      validUntil: '2027-01-01T00:00:00.000Z',
    });
  });

  it('reports a failed pre-read as a server error, never as a missing company', async () => {
    const { service, updates } = makeService({
      readError: { message: 'connection reset' },
    });

    await expect(
      service.setValidity(ACTOR_ID, TENANT_ID, '2027-08-01T00:00:00.000Z'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(updates).toHaveLength(0);
  });

  it('reports a company the read cannot find as not found, with no write', async () => {
    const { service, updates } = makeService();
    // A read that finds nothing is the only way to reach the 404 before the
    // update: makeService always returns the row, so build the miss here.
    const from = jest.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        }),
      }),
      update: jest.fn(),
    }));
    const factory = {
      createAdmin: jest.fn().mockReturnValue({ from }),
    } as unknown as SupabaseClientFactory;
    const missing = new AdminTenantValidityService(factory);

    await expect(
      missing.setValidity(ACTOR_ID, TENANT_ID, '2027-08-01T00:00:00.000Z'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(updates).toHaveLength(0);
    expect(from().update).not.toHaveBeenCalled();
  });

  it('reports a failed update as a server error', async () => {
    const { service } = makeService({
      trialEndsAt: '2027-06-01T00:00:00.000Z',
      updateError: { message: 'write refused' },
    });

    await expect(
      service.setValidity(ACTOR_ID, TENANT_ID, '2027-08-01T00:00:00.000Z'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('reports a write that matched no row as not found', async () => {
    const { service } = makeService({ updatedRow: null });

    await expect(
      service.setValidity(ACTOR_ID, TENANT_ID, '2027-08-01T00:00:00.000Z'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
