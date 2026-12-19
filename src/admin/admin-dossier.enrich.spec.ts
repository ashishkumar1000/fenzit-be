import type { PoolClient } from 'pg';
import { buildDossier, type DossierUser } from './admin-dossier';

type Row = Record<string, unknown>;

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

const AT = '2026-12-01T00:00:00.000Z';

function rowsFor(sql: string): Row[] {
  if (sql.includes('from public.leave_requests lr'))
    return [
      {
        start_date: '2026-12-05',
        end_date: '2026-12-06',
        part: 'full',
        reason: 'Sick',
        last_state: 'approved',
      },
    ];
  if (sql.includes('from public.leave_request_days\n'))
    return [{ leave_date: '2026-12-05', state: 'approved' }];
  if (sql.includes('from public.leave_events le'))
    return [
      {
        cause: 'submitted',
        actor: 'Asha',
        reason: null,
        dates: '{2026-12-05}',
        created_at: new Date(AT),
      },
    ];
  if (sql.includes('from public.user_skills us'))
    return [{ name: 'Plumbing' }, { name: 'Electrical' }];
  if (sql.includes('from public.memberships m join public.tenants t'))
    return [{ invited_by_name: 'Boss' }];
  if (sql.includes('where m.invited_by = $1'))
    return [
      {
        name: 'Ravi',
        phone_number: '9000000001',
        company_name: 'Acme',
        role: 'employee',
        status: 'invited',
      },
    ];
  if (sql.includes('from public.attendance_corrections c'))
    return [{ work_date: '2026-12-03', employee: 'Ravi', note: 'forgot' }];
  if (sql.includes('from public.notifications'))
    return [
      {
        event_type: 'leave_submitted',
        payload: { employeeName: 'Asha', officeName: 'HQ', pendingCount: 2 },
        read_at: null,
        pushed_at: new Date(AT),
        created_at: new Date(AT),
      },
      {
        event_type: 'all_summary_keys',
        payload: {
          notCheckedInCount: 4,
          workingDays: 3,
          endDate: '2026-12-20',
          startDate: '2026-12-18',
          workDate: '2026-12-17',
          leaveDate: '2026-12-16',
        },
        read_at: null,
        pushed_at: null,
        created_at: null,
      },
      {
        event_type: 'other',
        payload: null,
        read_at: null,
        pushed_at: null,
        created_at: null,
      },
      {
        event_type: 'other',
        payload: { unknown: 'x' },
        read_at: null,
        pushed_at: null,
        created_at: null,
      },
      {
        event_type: 'other',
        payload: 'text',
        read_at: null,
        pushed_at: null,
        created_at: null,
      },
    ];
  if (sql.includes('from public.audit_log\n        where'))
    return [
      {
        action: 'app_module.company_change',
        is_actor: true,
        created_at: new Date(AT),
      },
    ];
  if (sql.includes('from public.activity_logs a'))
    return [
      {
        event_type: 'job_created',
        job_number: 'JB-1',
        created_at: new Date(AT),
      },
    ];
  if (sql.includes('from public.report_requests'))
    return [
      { report_type: 'attendance', status: 'done', created_at: new Date(AT) },
    ];
  if (sql.includes('as audit_rows,')) return [{}];
  const emptySections = [
    'as attendance_records',
    'from public.attendance_office_assignments',
    'from public.jobs j',
    'from public.attendance_records where employee_id = $1',
    'as overrides_authored',
    'from public.attendance_attempts where employee_id = $1',
  ];
  if (emptySections.some((needle) => sql.includes(needle))) return [];
  throw new Error(`unexpected SQL: ${sql}`);
}

describe('buildDossier enriching sections', () => {
  it('maps leave, skills, invites, authored rows, notifications, audit, activity and reports', async () => {
    const query = jest.fn((sql: string) =>
      Promise.resolve({ rows: rowsFor(sql) }),
    );

    const dossier = await buildDossier(
      { query } as unknown as PoolClient,
      user,
      null,
    );

    expect(dossier.leave).toEqual([
      {
        start: '2026-12-05',
        end: '2026-12-06',
        part: 'full',
        reason: 'Sick',
        lastState: 'approved',
      },
    ]);
    expect(dossier.leaveDays).toEqual([
      { date: '2026-12-05', state: 'approved' },
    ]);
    expect(dossier.leaveEvents).toEqual([
      {
        cause: 'submitted',
        actor: 'Asha',
        reason: null,
        dates: '{2026-12-05}',
        createdAt: AT,
      },
    ]);
    expect(dossier.skills).toEqual(['Plumbing', 'Electrical']);
    expect(dossier.invites).toEqual({
      sent: [
        {
          name: 'Ravi',
          phone: '9000000001',
          company: 'Acme',
          role: 'employee',
          status: 'invited',
        },
      ],
      invitedBy: 'Boss',
    });
    expect(dossier.authored).toEqual({
      corrections: [
        { workDate: '2026-12-03', employee: 'Ravi', note: 'forgot' },
      ],
    });
    expect(dossier.notifications.map((n) => n.summary)).toEqual([
      'Asha · HQ · 2',
      '2026-12-16 · 2026-12-17 · 2026-12-18 · 2026-12-20 · 3 · 4',
      null,
      null,
      null,
    ]);
    expect(dossier.notifications[0]).toMatchObject({
      event: 'leave_submitted',
      read: null,
      pushed: AT,
      createdAt: AT,
    });
    expect(dossier.audit).toEqual([
      { action: 'app_module.company_change', isActor: true, createdAt: AT },
    ]);
    expect(dossier.activity).toEqual([
      { event: 'job_created', jobNumber: 'JB-1', createdAt: AT },
    ]);
    expect(dossier.reports).toEqual([
      { type: 'attendance', status: 'done', createdAt: AT },
    ]);
  });
});
