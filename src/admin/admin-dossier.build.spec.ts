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
  if (sql.includes('as audit_rows,'))
    return [
      {
        jobs: 4,
        skills: 2,
        audit_rows: 9,
        memberships: 3,
        notifications: 7,
      },
    ];
  if (sql.includes('as attendance_records'))
    return [
      {
        attendance_records: 5,
        attendance_attempts: 6,
        leave_requests: 1,
        reports: 2,
        activity_rows: 8,
        invites_sent: 1,
      },
    ];
  if (
    sql.includes(
      'from public.memberships m join public.tenants t on t.id = m.tenant_id',
    )
  )
    return [
      {
        tenant_id: 'tenant-1',
        role: 'owner',
        status: 'active',
        employee_code: 'EMP-001',
        created_at: new Date(AT),
        company_name: 'Acme',
        created_by: 'user-1',
        validity_until: '2027-03-01T00:00:00.000Z',
        invited_by_name: 'Boss',
      },
      {
        tenant_id: 'tenant-2',
        role: 'employee',
        status: 'invited',
        employee_code: null,
        created_at: new Date(AT),
        company_name: 'Beta',
        created_by: 'other',
        validity_until: null,
        invited_by_name: null,
      },
    ];
  if (sql.includes('from public.attendance_office_assignments'))
    return [
      {
        name: 'HQ',
        formatted_address: '12 MG Road',
        radius_m: 150,
        valid: 't',
      },
    ];
  if (sql.includes('from public.jobs j'))
    return [
      {
        job_number: 'JB-1',
        status: 'in_progress',
        priority: 'high',
        scheduled_start: new Date(AT),
        current_step: 'step-2',
        completed_at: null,
        service_location: 'Pune',
        photos: 3,
        customer: 'Cust A',
        skill: 'Plumbing',
      },
    ];
  if (sql.includes('from public.attendance_records where employee_id = $1'))
    return [
      {
        work_date: '2026-12-02',
        checkin_at: new Date(AT),
        checkout_at: null,
        mocked: false,
        checkin_distance_m: 12,
        checkout_distance_m: null,
      },
    ];
  if (sql.includes('as overrides_authored'))
    return [
      {
        attempts: 6,
        corrections: 1,
        overrides: 2,
        overrides_authored: 1,
        weekly_off: 3,
        enrolments: 1,
      },
    ];
  if (sql.includes('from public.attendance_attempts where employee_id = $1'))
    return [
      {
        kind: 'checkin',
        outcome: 'accepted',
        provider: 'gps',
        distance_m: 10,
        mocked: false,
        created_at: new Date(AT),
      },
    ];
  if (sql.includes('from public.tenants t where t.id = $1'))
    return [
      {
        is_founder: true,
        address: '12 MG Road',
        state_code: 'MH',
        timezone: 'Asia/Kolkata',
        gstin: 'GSTIN',
        upi_vpa: 'acme@upi',
        validity_until: '2027-03-01T00:00:00.000Z',
        customers: 2,
        jobs: 4,
        members: 3,
        attendance_rows: 5,
      },
    ];
  const emptySections = [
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
  if (emptySections.some((needle) => sql.includes(needle))) return [];
  throw new Error(`unexpected SQL: ${sql}`);
}

describe('buildDossier core sections', () => {
  it('assembles counts, memberships, offices, jobs, attendance and company', async () => {
    const query = jest.fn((sql: string) =>
      Promise.resolve({ rows: rowsFor(sql) }),
    );

    const dossier = await buildDossier(
      { query } as unknown as PoolClient,
      user,
      { tenantId: 'tenant-1', companyName: 'Acme' },
    );

    expect(dossier.counts).toEqual({
      jobs: 4,
      skills: 2,
      auditRows: 9,
      membershipsAll: 3,
      notifications: 7,
      attendanceRecords: 5,
      attendanceAttempts: 6,
      leaveRequests: 1,
      reports: 2,
      activityRows: 8,
      invitesSent: 1,
    });
    expect(dossier.memberships).toEqual([
      {
        companyId: 'tenant-1',
        company: 'Acme',
        role: 'owner',
        status: 'active',
        employeeCode: 'EMP-001',
        invitedBy: 'Boss',
        joined: AT,
        isFounder: true,
        validityUntil: '2027-03-01T00:00:00.000Z',
      },
      {
        companyId: 'tenant-2',
        company: 'Beta',
        role: 'employee',
        status: 'invited',
        employeeCode: null,
        invitedBy: null,
        joined: AT,
        isFounder: false,
        validityUntil: null,
      },
    ]);
    expect(dossier.offices).toEqual([
      { name: 'HQ', address: '12 MG Road', radius: 150, valid: 't' },
    ]);
    expect(dossier.jobs).toEqual([
      {
        jobNumber: 'JB-1',
        status: 'in_progress',
        priority: 'high',
        scheduledStart: AT,
        currentStep: 'step-2',
        completedAt: null,
        serviceLocation: 'Pune',
        photos: 3,
        customer: 'Cust A',
        skill: 'Plumbing',
      },
    ]);
    expect(dossier.attendance).toEqual({
      recent: [
        {
          workDate: '2026-12-02',
          checkin: AT,
          checkout: null,
          checkinDistance: 12,
          checkoutDistance: null,
          mocked: false,
        },
      ],
      attempts: [
        {
          kind: 'checkin',
          outcome: 'accepted',
          provider: 'gps',
          distance: 10,
          mocked: false,
          createdAt: AT,
        },
      ],
      records: 5,
      attemptsCount: 6,
      corrections: 1,
      overrides: 2,
      overridesAuthored: 1,
      weeklyOff: 3,
      enrolments: 1,
    });
    expect(dossier.company).toEqual({
      name: 'Acme',
      members: 3,
      customers: 2,
      jobs: 4,
      attendanceRows: 5,
      address: '12 MG Road',
      state: 'MH',
      timezone: 'Asia/Kolkata',
      isFounder: true,
      gstin: 'GSTIN',
      upi: 'acme@upi',
      validityUntil: '2027-03-01T00:00:00.000Z',
    });
  });

  it('leaves company null and skips the company query when there is no live membership', async () => {
    const queries: string[] = [];
    const query = jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve({ rows: rowsFor(sql) });
    });

    const dossier = await buildDossier(
      { query } as unknown as PoolClient,
      user,
      null,
    );

    expect(dossier.company).toBeNull();
    expect(queries.some((sql) => sql.includes('where t.id = $1'))).toBe(false);
  });
});
