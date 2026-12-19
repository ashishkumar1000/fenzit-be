import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { AdminService } from './admin.service';

type Row = Record<string, unknown>;

function txForLookup(opts: { user?: Row | null; live?: Row | null } = {}) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const query = jest.fn((sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (sql.includes('from public.users') && sql.includes('country_code = $1'))
      return Promise.resolve({ rows: opts.user ? [opts.user] : [] });
    if (sql.includes("m.status <> 'removed'"))
      return Promise.resolve({ rows: opts.live ? [opts.live] : [] });
    if (sql.includes('as audit_rows,'))
      return Promise.resolve({
        rows: [
          {
            jobs: 2,
            skills: 1,
            audit_rows: 0,
            memberships: 1,
            notifications: 4,
          },
        ],
      });
    if (sql.includes('as attendance_records'))
      return Promise.resolve({
        rows: [
          {
            attendance_records: 3,
            attendance_attempts: 0,
            leave_requests: 0,
            reports: 0,
            activity_rows: 0,
            invites_sent: 0,
          },
        ],
      });
    if (
      sql.includes(
        'from public.memberships m join public.tenants t on t.id = m.tenant_id',
      )
    )
      return Promise.resolve({ rows: [] });
    if (sql.includes('where t.id = $1'))
      return Promise.resolve({
        rows: [
          {
            members: 1,
            customers: 2,
            jobs: 3,
            attendance_rows: 4,
            is_founder: true,
            address: '12 MG Road',
            state_code: 'MH',
            timezone: 'Asia/Kolkata',
            gstin: null,
            upi_vpa: null,
            validity_until: '2027-03-01T00:00:00.000Z',
          },
        ],
      });
    const emptySections = [
      'from public.attendance_office_assignments',
      'from public.jobs j',
      'from public.attendance_records where employee_id = $1',
      'as overrides_authored',
      'from public.attendance_attempts where employee_id = $1',
      'from public.leave_requests lr',
      'from public.leave_request_days\n',
      'from public.leave_events le',
      'from public.user_skills us',
      'where m.invited_by = $1',
      'from public.attendance_corrections c',
      'from public.notifications',
      'from public.audit_log\n        where',
      'from public.activity_logs a',
      'from public.report_requests',
    ];
    if (emptySections.some((needle) => sql.includes(needle)))
      return Promise.resolve({ rows: [] });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { query, queries };
}

describe('AdminService.lookup', () => {
  let service: AdminService;
  let pg: { withTransaction: jest.Mock };
  let adminClient: {
    from: jest.Mock;
    auth: { admin: { getUserById: jest.Mock } };
  };
  let txQuery: jest.Mock;
  let txQueries: Array<{ sql: string; params?: unknown[] }>;
  let dialResult: { data: unknown; error: unknown };
  let dialThrows: Error | null;
  let getUserById: jest.Mock;

  const userRow: Row = {
    id: 'user-1',
    name: 'Asha Rai',
    country_code: '+1',
    phone_number: '2125550100',
    email: 'asha@example.com',
    platform_admin: true,
    disabled: false,
    created_at: '2026-01-01T00:00:00.000Z',
  };

  function setTx(opts: { user?: Row | null; live?: Row | null } = {}) {
    const built = txForLookup(opts);
    txQuery = built.query;
    txQueries = built.queries;
    pg.withTransaction.mockImplementation(
      (fn: (tx: { query: jest.Mock }) => unknown) => fn({ query: txQuery }),
    );
  }

  beforeEach(() => {
    dialResult = {
      data: [{ dial_code: '+1' }, { dial_code: '+91' }],
      error: null,
    };
    dialThrows = null;
    getUserById = jest.fn().mockResolvedValue({
      data: {
        user: {
          last_sign_in_at: '2026-12-01T10:00:00.000Z',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      },
      error: null,
    });
    adminClient = {
      from: jest.fn((table: string) => {
        if (table === 'country_codes')
          return {
            select: jest.fn(() =>
              dialThrows
                ? Promise.reject(dialThrows)
                : Promise.resolve(dialResult),
            ),
          };
        throw new Error(`unexpected table ${table}`);
      }),
      auth: { admin: { getUserById } },
    };
    const factory = { createAdmin: jest.fn(() => adminClient) };
    pg = { withTransaction: jest.fn() };
    service = new AdminService(
      pg as unknown as PgPoolFactory,
      factory as unknown as SupabaseClientFactory,
    );
    setTx({ user: userRow, live: { tenant_id: 't1', company_name: 'Acme' } });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects an unparseable number before touching the database', async () => {
    const error = await service.lookup('12345').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message:
        'Enter the full phone number, including the country code (for example +91 98765 43210)',
    });
    expect(pg.withTransaction).not.toHaveBeenCalled();
  });

  it('resolves the country code from the stored dial codes and returns the merged dossier', async () => {
    const result = await service.lookup('+1 (212) 555-0100');

    expect(result.user).toEqual({
      id: 'user-1',
      name: 'Asha Rai',
      countryCode: '+1',
      phoneNumber: '2125550100',
      email: 'asha@example.com',
      platformAdmin: true,
      disabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSignInAt: '2026-12-01T10:00:00.000Z',
      authCreatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(result.counts).toMatchObject({
      jobs: 2,
      skills: 1,
      attendanceRecords: 3,
      notifications: 4,
    });
    expect(result.company).toEqual({
      name: 'Acme',
      members: 1,
      customers: 2,
      jobs: 3,
      attendanceRows: 4,
      address: '12 MG Road',
      state: 'MH',
      timezone: 'Asia/Kolkata',
      isFounder: true,
      gstin: null,
      upi: null,
      validityUntil: '2027-03-01T00:00:00.000Z',
    });
    expect(
      txQueries.find((q) => q.sql.includes('country_code = $1'))?.params,
    ).toEqual(['+1', '2125550100']);
    expect(getUserById).toHaveBeenCalledWith('user-1');
  });

  it('answers 404 with the normalised number when nobody owns it', async () => {
    setTx({ user: null });

    const error = await service.lookup('98765 43210').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'No person with the number +91 9876543210',
    });
    expect(getUserById).not.toHaveBeenCalled();
    expect(pg.withTransaction).toHaveBeenCalledTimes(1);
  });

  it('falls back to +91 when the dial-code read errors', async () => {
    dialResult = { data: null, error: { code: '08006' } };
    setTx({
      user: { ...userRow, country_code: '+91', phone_number: '9876543210' },
    });

    const result = await service.lookup('+91 98765 43210');

    expect(result.user).toMatchObject({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
    expect(
      txQueries.find((q) => q.sql.includes('country_code = $1'))?.params,
    ).toEqual(['+91', '9876543210']);
  });

  it('falls back to +91 when the dial-code read throws', async () => {
    dialThrows = new Error('network down');
    setTx({
      user: { ...userRow, country_code: '+91', phone_number: '9876543210' },
    });

    const result = await service.lookup('+91 98765 43210');

    expect(result.user).toMatchObject({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
    expect(
      txQueries.find((q) => q.sql.includes('country_code = $1'))?.params,
    ).toEqual(['+91', '9876543210']);
  });

  it('returns null auth facts when the auth lookup reports an error', async () => {
    getUserById.mockResolvedValue({
      data: null,
      error: { message: 'auth schema unavailable' },
    });

    const result = await service.lookup('+1 212 555 0100');

    expect(result.user.lastSignInAt).toBeNull();
    expect(result.user.authCreatedAt).toBeNull();
  });

  it('returns null auth facts when the auth lookup throws', async () => {
    getUserById.mockRejectedValue(new Error('auth down'));

    const result = await service.lookup('+1 212 555 0100');

    expect(result.user.lastSignInAt).toBeNull();
    expect(result.user.authCreatedAt).toBeNull();
  });

  it('returns null auth facts when the auth user has no timestamps', async () => {
    getUserById.mockResolvedValue({
      data: { user: { last_sign_in_at: null, created_at: undefined } },
      error: null,
    });

    const result = await service.lookup('+1 212 555 0100');

    expect(result.user.lastSignInAt).toBeNull();
    expect(result.user.authCreatedAt).toBeNull();
  });
});
