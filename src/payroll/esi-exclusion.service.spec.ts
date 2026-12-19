import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import {
  hasEsiNumber,
  PayrollEsiExclusionService,
} from './esi-exclusion.service';

jest.mock('../members/write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
}));

/**
 * The ESI exclusion: only someone with an IP number can be stopped (anyone
 * else is never deducted, so the flag would be inert); absence means false;
 * an identical re-save writes nothing; a stale flag on someone who later
 * lost the number is not reported as a stop.
 */
function build(
  opts: {
    membership?: Record<string, unknown> | null;
    existingRow?: Record<string, unknown> | null;
    saveResult?: Record<string, unknown> | null;
    saveError?: { message: string } | null;
    exclusionRows?: Array<Record<string, unknown>>;
    rosterRows?: Array<Record<string, unknown>>;
    membershipError?: { message: string } | null;
    existingError?: { message: string } | null;
    exclusionsListError?: { message: string } | null;
    rosterError?: { message: string } | null;
  } = {},
) {
  const upsertPayloads: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<Record<string, unknown>> = [];
  const mkBuilder = (table: string) => {
    const b: Record<string, unknown> = {};
    let upsertPayload: Record<string, unknown> | undefined;
    let isProbe = false;
    b['select'] = jest.fn(() => b);
    b['eq'] = jest.fn(() => b);
    b['single'] = jest.fn(() => b);
    b['maybeSingle'] = jest.fn(() => {
      isProbe = true;
      return b;
    });
    b['upsert'] = jest.fn((payload: Record<string, unknown>) => {
      upsertPayload = payload;
      upsertPayloads.push(payload);
      return b;
    });
    b['then'] = (resolve: (v: unknown) => void) => {
      if (upsertPayload !== undefined) {
        resolve({
          data: opts.saveResult ?? null,
          error: opts.saveError ?? null,
        });
      } else if (table === 'memberships') {
        resolve({
          data: isProbe ? (opts.membership ?? null) : (opts.rosterRows ?? []),
          error: isProbe
            ? (opts.membershipError ?? null)
            : (opts.rosterError ?? null),
        });
      } else {
        resolve({
          data: isProbe
            ? (opts.existingRow ?? null)
            : (opts.exclusionRows ?? []),
          error: isProbe
            ? (opts.existingError ?? null)
            : (opts.exclusionsListError ?? null),
        });
      }
    };
    return b;
  };
  const admin = {
    from: jest.fn((table: string) => mkBuilder(table)),
    rpc: jest.fn((fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, ...args });
      return Promise.resolve({ data: null, error: null });
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  return {
    service: new PayrollEsiExclusionService(factory),
    upsertPayloads,
    rpcCalls,
  };
}

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return (e as HttpException).getStatus();
  }
  throw new Error('expected the call to be refused');
}

const owner: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const withNumber = { id: 'm1', esi_number: '1234567890' };
const withoutNumber = { id: 'm2', esi_number: null };

describe('hasEsiNumber', () => {
  it('a blank or whitespace-only number is not a number', () => {
    expect(hasEsiNumber({ esi_number: null })).toBe(false);
    expect(hasEsiNumber({ esi_number: '' })).toBe(false);
    expect(hasEsiNumber({ esi_number: '   ' })).toBe(false);
    expect(hasEsiNumber({ esi_number: '1234567890' })).toBe(true);
  });
});

describe('PayrollEsiExclusionService.save', () => {
  it('excludes a member with a number and audits', async () => {
    const t = build({
      membership: withNumber,
      saveResult: { excluded: true, updated_at: '2026-12-01T00:00:00Z' },
    });
    const view = await t.service.save(owner, 'u1', { excluded: true });
    expect(view.excluded).toBe(true);
    expect(t.upsertPayloads[0]).toMatchObject({
      tenant_id: 'tenant-A',
      membership_id: 'm1',
      excluded: true,
    });
    expect(t.rpcCalls[0]['p_action']).toBe('payroll.esi_exclusion_set');
  });

  it('refuses to exclude someone with no ESI number (422) and writes nothing', async () => {
    const t = build({ membership: withoutNumber });
    expect(
      await httpError(t.service.save(owner, 'u2', { excluded: true })),
    ).toBe(422);
    expect(t.upsertPayloads).toHaveLength(0);
  });

  it('refuses to exclude someone whose number is only spaces', async () => {
    const t = build({ membership: { id: 'm3', esi_number: '  ' } });
    expect(
      await httpError(t.service.save(owner, 'u3', { excluded: true })),
    ).toBe(422);
  });

  it('an unknown member is 404', async () => {
    const t = build({ membership: null });
    expect(
      await httpError(t.service.save(owner, 'ghost', { excluded: true })),
    ).toBe(404);
  });

  it('an identical re-save writes and audits nothing', async () => {
    const t = build({
      membership: withNumber,
      existingRow: { excluded: true, updated_at: '2026-11-01T00:00:00Z' },
    });
    const view = await t.service.save(owner, 'u1', { excluded: true });
    expect(view.updatedAt).toBe('2026-11-01T00:00:00Z');
    expect(t.upsertPayloads).toHaveLength(0);
    expect(t.rpcCalls).toHaveLength(0);
  });

  it('saving false with no row stores nothing', async () => {
    const t = build({ membership: withNumber });
    const view = await t.service.save(owner, 'u1', { excluded: false });
    expect(view.excluded).toBe(false);
    expect(t.upsertPayloads).toHaveLength(0);
  });

  it('un-excluding is allowed even after the number was removed', async () => {
    const t = build({
      membership: withoutNumber,
      existingRow: { excluded: true, updated_at: '2026-11-01T00:00:00Z' },
      saveResult: { excluded: false, updated_at: '2026-12-01T00:00:00Z' },
    });
    const view = await t.service.save(owner, 'u2', { excluded: false });
    expect(view.excluded).toBe(false);
    expect(t.upsertPayloads).toHaveLength(1);
  });

  it('a write failure is a 500', async () => {
    const t = build({ membership: withNumber, saveError: { message: 'boom' } });
    expect(
      await httpError(t.service.save(owner, 'u1', { excluded: true })),
    ).toBe(500);
  });
});

describe('PayrollEsiExclusionService.read / list', () => {
  it('read reports false for a stale flag when the number is gone', async () => {
    const t = build({
      membership: withoutNumber,
      existingRow: { excluded: true, updated_at: '2026-11-01T00:00:00Z' },
    });
    expect((await t.service.read(owner, 'u2')).excluded).toBe(false);
  });

  it('read reports not excluded with the epoch timestamp when no row exists', async () => {
    const t = build({ membership: withNumber, existingRow: null });
    await expect(t.service.read(owner, 'u1')).resolves.toEqual({
      excluded: false,
      updatedAt: '1970-01-01T00:00:00.000Z',
    });
  });

  it('list splits the roster by number and drops a stale stop', async () => {
    const t = build({
      rosterRows: [withNumber, withoutNumber],
      exclusionRows: [{ membership_id: 'm1' }, { membership_id: 'm2' }],
    });
    const out = await t.service.list(owner);
    expect(out.membershipIds).toEqual(['m1']);
    expect(out.configuredMembershipIds).toEqual(['m1']);
    expect(out.missingEsiNumberMembershipIds).toEqual(['m2']);
  });

  it('a failed membership probe answers 500, never 404 or false', async () => {
    const t = build({ membershipError: { message: 'db down' } });
    expect(await httpError(t.service.read(owner, 'u1'))).toBe(500);
  });

  it('a failed exclusions list read answers 500', async () => {
    const t = build({ exclusionsListError: { message: 'db down' } });
    expect(await httpError(t.service.list(owner))).toBe(500);
  });

  it('a failed roster read answers 500', async () => {
    const t = build({ rosterError: { message: 'db down' } });
    expect(await httpError(t.service.list(owner))).toBe(500);
  });

  it('a failed exclusion read answers 500', async () => {
    const t = build({
      membership: withNumber,
      existingError: { message: 'db down' },
    });
    expect(await httpError(t.service.read(owner, 'u1'))).toBe(500);
  });

  it('a failed existing-exclusion probe in save answers 500 and writes nothing', async () => {
    const t = build({
      membership: withNumber,
      existingError: { message: 'db down' },
    });
    expect(
      await httpError(t.service.save(owner, 'u1', { excluded: true })),
    ).toBe(500);
    expect(t.upsertPayloads).toHaveLength(0);
  });
});
