import type { PoolClient } from 'pg';
import { buildDossier, type DossierUser } from './admin-dossier';

const user: DossierUser = {
  id: 'user-1',
  name: 'Asha Rai',
  countryCode: '+91',
  phoneNumber: '9876543210',
  email: null,
  platformAdmin: false,
  disabled: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

type QueryResult = { rows: unknown[] };
type Handler = () => Promise<QueryResult>;

const ok =
  (rows: unknown[] = []): Handler =>
  () =>
    Promise.resolve({ rows });

/** Every query buildDossier issues with no live membership, answering empty. */
const DEFAULT_HANDLERS: Array<[string, Handler]> = [
  ['as audit_rows,', ok([{}])],
  ['as attendance_records', ok()],
  [
    'from public.memberships m join public.tenants t on t.id = m.tenant_id',
    ok(),
  ],
  ['from public.attendance_office_assignments', ok()],
  ['from public.jobs j', ok()],
  ['from public.attendance_records where employee_id = $1', ok()],
  ['as overrides_authored', ok()],
  ['from public.attendance_attempts where employee_id = $1', ok()],
  ['from public.leave_requests lr', ok()],
  ['from public.leave_request_days\n', ok()],
  ['from public.leave_events le', ok()],
  ['from public.user_skills us', ok()],
  ['where m.invited_by = $1', ok()],
  ['from public.attendance_corrections c', ok()],
  ['from public.notifications', ok()],
  ['from public.audit_log\n        where', ok()],
  ['from public.activity_logs a', ok()],
  ['from public.report_requests', ok()],
];

function queryWith(
  overrides: Array<[string, Handler]> = [],
): jest.Mock<Promise<QueryResult>, [string]> {
  const handlers = [...overrides, ...DEFAULT_HANDLERS];
  return jest.fn((sql: string) => {
    const match = handlers.find(([needle]) => sql.includes(needle));
    if (!match) throw new Error(`unexpected SQL: ${sql}`);
    return match[1]();
  });
}

describe('buildDossier failure handling', () => {
  it('degrades a drifted or timed-out enriching section to empty without failing the dossier', async () => {
    const query = queryWith([
      [
        'from public.attendance_office_assignments',
        () => Promise.reject({ code: '42P01' }),
      ],
      [
        'from public.leave_request_days\n',
        () => Promise.reject({ code: '42703' }),
      ],
      ['from public.leave_events le', () => Promise.reject({ code: '57014' })],
    ]);

    const dossier = await buildDossier(
      { query } as unknown as PoolClient,
      user,
      null,
    );

    expect(dossier.offices).toEqual([]);
    expect(dossier.leaveDays).toEqual([]);
    expect(dossier.leaveEvents).toEqual([]);
  });

  it('rethrows an unexpected enrichment failure', async () => {
    const query = queryWith([
      ['from public.user_skills us', () => Promise.reject({ code: '23505' })],
    ]);

    await expect(
      buildDossier({ query } as unknown as PoolClient, user, null),
    ).rejects.toEqual({ code: '23505' });
  });

  it('rethrows a non-object enrichment rejection', async () => {
    const query = queryWith([
      [
        'from public.report_requests',
        () => Promise.reject(new Error('superuser not available')),
      ],
    ]);

    await expect(
      buildDossier({ query } as unknown as PoolClient, user, null),
    ).rejects.toThrow('superuser not available');
  });
});
