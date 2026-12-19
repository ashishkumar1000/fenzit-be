import { ATTENDANCE_NOTIFICATION_EVENT as A } from '../attendance/notification-events';
import { PENDING_JOB_EVENT } from '../jobs/pending-job-notifications';
import { JOB_ASSIGNED_EVENT } from '../jobs/job-notifications';
import { PUSH_CHANNEL, pushCopyForEvent } from './push-copy';

describe('push copy — reports and holidays', () => {
  it('report_ready uses the label and degrades when missing or too long', () => {
    expect(
      pushCopyForEvent('report_ready', {
        reportLabel: 'Technician Job Report',
      }),
    ).toMatchObject({
      title: 'Report ready',
      body: 'Technician Job Report is ready to view.',
      channel: PUSH_CHANNEL.reports,
      visibility: 'PRIVATE',
    });
    expect(pushCopyForEvent('report_ready', {})).toMatchObject({
      body: 'Your report is ready to view.',
    });
    const long = pushCopyForEvent('report_ready', {
      reportLabel: 'R'.repeat(50),
    }).body;
    expect(long).toContain('…');
    expect(long).not.toContain('R'.repeat(50));
  });

  it.each([
    ['REPORT_GENERATION_FAILED', 'Report generation failed. Try again.'],
    ['REPORT_TOO_LARGE', 'Too many jobs in range. Narrow the date range.'],
    ['SOMETHING_ELSE', 'Error (code: SOMETHING_ELSE)'],
  ])('report_failed maps %s to the expected body', (errorCode, body) => {
    expect(pushCopyForEvent('report_failed', { errorCode })).toMatchObject({
      title: 'Report failed',
      body,
      visibility: 'PRIVATE',
    });
  });

  it('report_failed with no error code falls back to the generic line', () => {
    expect(pushCopyForEvent('report_failed', {})).toMatchObject({
      title: 'Report failed',
      body: 'This report failed. Try again.',
    });
  });

  it.each([
    [A.HOLIDAY_ADDED, 'Holiday added'],
    [A.HOLIDAY_REMOVED, 'Holiday removed'],
  ])(
    '%s formats name and long date on the attendance channel',
    (event, title) => {
      expect(
        pushCopyForEvent(event, {
          holidayName: 'Diwali',
          holidayDate: '2026-11-08',
        }),
      ).toEqual({
        title,
        body: 'Diwali — Sun, 8 Nov, 2026',
        channel: PUSH_CHANNEL.attendance,
        visibility: 'PUBLIC',
      });
      expect(pushCopyForEvent(event, { holidayName: 'Diwali' }).body).toBe(
        'Diwali',
      );
      expect(pushCopyForEvent(event, { holidayDate: '2026-11-08' }).body).toBe(
        'Sun, 8 Nov, 2026',
      );
      expect(pushCopyForEvent(event, {}).body).toBe('');
    },
  );

  it('holidays truncate an over-long name to the body cap', () => {
    const body = pushCopyForEvent(A.HOLIDAY_ADDED, {
      holidayName: 'H'.repeat(40),
      holidayDate: '2026-11-08',
    }).body;
    expect(body.startsWith(`${'H'.repeat(30)}…`)).toBe(true);
  });
});

describe('push copy — attendance reminders and fake location', () => {
  it('fake_location names the employee and attempt count, with fallbacks', () => {
    expect(
      pushCopyForEvent(A.FAKE_LOCATION, {
        employeeName: 'Ravi',
        attemptCount: 3,
      }),
    ).toEqual({
      title: 'Fake location alert',
      body: 'Ravi — attempt 3 this month',
      channel: PUSH_CHANNEL.attendance,
      visibility: 'PRIVATE',
    });
    expect(pushCopyForEvent(A.FAKE_LOCATION, { attemptCount: 0 }).body).toBe(
      'An employee — attempt 0 this month',
    );
    expect(
      pushCopyForEvent(A.FAKE_LOCATION, {
        employeeName: 'Ravi',
        attemptCount: -1,
      }).body,
    ).toBe('Ravi');
    expect(
      pushCopyForEvent(A.FAKE_LOCATION, {
        employeeName: 'Ravi',
        attemptCount: 1.5,
      }).body,
    ).toBe('Ravi');
  });

  it('check-in and check-out reminders are fixed public attendance copy', () => {
    expect(pushCopyForEvent(A.REMINDER_CHECKIN, {})).toEqual({
      title: 'Check-in reminder',
      body: "You haven't checked in yet today.",
      channel: PUSH_CHANNEL.attendance,
      visibility: 'PUBLIC',
    });
    expect(pushCopyForEvent(A.REMINDER_CHECKOUT, {})).toEqual({
      title: 'Check-out reminder',
      body: "You haven't checked out yet today.",
      channel: PUSH_CHANNEL.attendance,
      visibility: 'PUBLIC',
    });
  });

  it('not-checked-in copy distinguishes one from many and degrades on bad input', () => {
    expect(
      pushCopyForEvent(A.REMINDER_NOT_CHECKED_IN, {
        officeName: 'Pune HQ',
        notCheckedInCount: 1,
      }).body,
    ).toBe("1 hasn't checked in at Pune HQ.");
    expect(
      pushCopyForEvent(A.REMINDER_NOT_CHECKED_IN, {
        officeName: 'Pune HQ',
        notCheckedInCount: 4,
      }).body,
    ).toBe("4 haven't checked in at Pune HQ.");
    for (const payload of [
      { officeName: 'Pune HQ', notCheckedInCount: 0 },
      { officeName: '', notCheckedInCount: 2 },
      { notCheckedInCount: 2 },
      { officeName: 'Pune HQ', notCheckedInCount: -2 },
    ]) {
      const copy = pushCopyForEvent(A.REMINDER_NOT_CHECKED_IN, payload);
      expect(copy.title).toBe('Not checked in');
      expect(copy.body).toBe('');
    }
  });
});

describe('push copy — job events and formatting', () => {
  it('job.assigned formats the scheduled time in IST, including noon and midnight', () => {
    expect(
      pushCopyForEvent(JOB_ASSIGNED_EVENT, {
        job_number: 'JB-1',
        scheduled_start: '2026-11-07T05:00:00Z',
      }).body,
    ).toBe('JB-1 · 7 Nov, 10:30 AM');
    expect(
      pushCopyForEvent(JOB_ASSIGNED_EVENT, {
        job_number: 'JB-1',
        scheduled_start: '2026-11-07T06:30:00Z',
      }).body,
    ).toBe('JB-1 · 7 Nov, 12:00 PM');
    expect(
      pushCopyForEvent(JOB_ASSIGNED_EVENT, {
        job_number: 'JB-1',
        scheduled_start: '2026-11-07T18:30:00Z',
      }).body,
    ).toBe('JB-1 · 8 Nov, 12:00 AM');
    expect(
      pushCopyForEvent(JOB_ASSIGNED_EVENT, {
        job_number: 'JB-1',
        scheduled_start: 'not-a-date',
      }).body,
    ).toBe('JB-1');
    expect(pushCopyForEvent(JOB_ASSIGNED_EVENT, {}).body).toBe('');
  });

  it('pending-job lifecycle events join whichever fields are present', () => {
    const full = {
      job_number: 'JB-2026-0007',
      customer_name: 'Asha Traders',
      employee_name: 'Ravi Kumar',
    };
    expect(pushCopyForEvent(PENDING_JOB_EVENT.SUBMITTED, full)).toMatchObject({
      title: 'Job awaiting approval',
      body: 'JB-2026-0007 · Asha Traders · Ravi Kumar',
    });
    for (const [event, title] of [
      [PENDING_JOB_EVENT.APPROVED, 'Job approved'],
      [PENDING_JOB_EVENT.REJECTED, 'Job not approved'],
      [PENDING_JOB_EVENT.CANCELLED, 'Pending job cancelled'],
      [PENDING_JOB_EVENT.EDITED, 'Owner edited your job'],
    ] as const) {
      expect(pushCopyForEvent(event, full)).toMatchObject({
        title,
        body: 'JB-2026-0007 · Asha Traders',
      });
      expect(pushCopyForEvent(event, { job_number: 'JB-9' }).body).toBe('JB-9');
    }
  });

  it('an unknown event whose type humanises to empty falls back to "Notification"', () => {
    expect(pushCopyForEvent('___', {}).title).toBe('Notification');
  });
});
