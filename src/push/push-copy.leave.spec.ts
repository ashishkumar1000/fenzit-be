import { ATTENDANCE_NOTIFICATION_EVENT as A } from '../attendance/notification-events';
import { PUSH_CHANNEL, pushCopyForEvent } from './push-copy';

describe('push copy — leave lifecycle', () => {
  const spanned = {
    employeeName: 'Ravi',
    startDate: '2026-09-30',
    endDate: '2026-10-02',
    workingDays: 3,
  };

  it('leave.applied formats single days, ranges, working days and drift', () => {
    expect(
      pushCopyForEvent('leave.applied', {
        ...spanned,
        startDate: '2026-09-30',
        endDate: '2026-09-30',
        workingDays: 1,
      }),
    ).toEqual({
      title: 'Ravi applied for leave',
      body: '30 Sep 2026 · 1 working day',
      channel: PUSH_CHANNEL.attendance,
      visibility: 'PRIVATE',
    });
    expect(pushCopyForEvent('leave.applied', spanned).body).toBe(
      '30 Sep 2026 – 2 Oct 2026 · 3 working days',
    );
    expect(
      pushCopyForEvent('leave.applied', {
        ...spanned,
        startDate: '2026-09-14',
        endDate: '2026-09-18',
        workingDays: undefined,
      }).body,
    ).toBe('14–18 Sep 2026');
    expect(
      pushCopyForEvent('leave.applied', {
        employeeName: undefined,
        startDate: '2026-09-30',
      }),
    ).toMatchObject({ title: 'Leave updated', body: '' });
  });

  it('leave.employee_cancelled lists cancelled dates then falls back to the span', () => {
    expect(
      pushCopyForEvent('leave.employee_cancelled', {
        employeeName: 'Ravi',
        cancelledDates: ['2026-09-14', '2026-09-15'],
      }),
    ).toMatchObject({
      title: 'Ravi cancelled leave',
      body: '14 Sep 2026, 15 Sep 2026',
    });
    expect(
      pushCopyForEvent('leave.employee_cancelled', {
        employeeName: 'Ravi',
        startDate: '2026-09-14',
        endDate: '2026-09-15',
      }).body,
    ).toBe('14–15 Sep 2026');
    expect(
      pushCopyForEvent('leave.employee_cancelled', { employeeName: 'Ravi' })
        .body,
    ).toBe('');
    expect(
      pushCopyForEvent('leave.employee_cancelled', {
        startDate: '2026-09-14',
      }),
    ).toMatchObject({ title: 'Leave updated', body: '' });
  });

  it('leave.checkin_auto_cancel states the cancelled day or degrades', () => {
    expect(
      pushCopyForEvent('leave.checkin_auto_cancel', {
        employeeName: 'Ravi',
        leaveDate: '2026-09-30',
      }),
    ).toMatchObject({
      title: 'Ravi checked in on leave',
      body: 'Their leave on 30 Sep 2026 was cancelled.',
    });
    for (const payload of [
      { leaveDate: '2026-09-30' },
      { employeeName: 'Ravi', leaveDate: 'bad' },
    ]) {
      expect(
        pushCopyForEvent('leave.checkin_auto_cancel', payload),
      ).toMatchObject({ title: 'Leave updated', body: '' });
    }
  });

  it('approver added/removed bodies carry the name and span or empty on drift', () => {
    expect(
      pushCopyForEvent('leave.approver_added', {
        employeeName: 'Ravi',
        startDate: '2026-10-01',
        endDate: '2026-10-03',
        workingDays: 2,
      }),
    ).toMatchObject({
      title: 'Leave awaiting your approval',
      body: 'Ravi · 1–3 Oct 2026 · 2 working days',
    });
    expect(
      pushCopyForEvent('leave.approver_removed', {
        employeeName: 'Ravi',
        startDate: '2026-10-01',
        endDate: '2026-10-03',
      }),
    ).toMatchObject({
      title: 'No longer yours to approve',
      body: 'Ravi · 1–3 Oct 2026',
    });
    expect(
      pushCopyForEvent('leave.approver_added', { startDate: '2026-10-01' })
        .body,
    ).toBe('');
  });

  it('leave.approved reads the span only (the approval note stays out of the body)', () => {
    const copy = pushCopyForEvent('leave.approved', {
      ...spanned,
      reason: 'Private approval note — do not leak',
    });
    expect(copy).toMatchObject({
      title: 'Leave approved',
      body: '30 Sep 2026 – 2 Oct 2026 · 3 working days',
    });
    expect(copy.body).not.toContain('Private approval note');
  });

  it('leave.rejected quotes a reason (truncated to 40) and degrades on drift', () => {
    expect(
      pushCopyForEvent('leave.rejected', {
        startDate: '2026-10-01',
        endDate: '2026-10-03',
        reason: 'Too busy',
      }),
    ).toMatchObject({
      title: 'Leave rejected',
      body: '1–3 Oct 2026 — "Too busy"',
    });
    const long = pushCopyForEvent('leave.rejected', {
      startDate: '2026-10-01',
      reason: 'R'.repeat(60),
    }).body;
    expect(long).toContain(`"${'R'.repeat(40)}…"`);
    expect(
      pushCopyForEvent('leave.rejected', { startDate: '2026-10-01' }).body,
    ).toBe('1 Oct 2026');
    expect(
      pushCopyForEvent('leave.rejected', { reason: 'No dates' }),
    ).toMatchObject({ title: 'Leave updated', body: '' });
  });

  it('leave.owner_revoked uses singular/plural verbs and optional reason', () => {
    expect(
      pushCopyForEvent('leave.owner_revoked', {
        revokedDates: ['2026-09-14'],
      }),
    ).toMatchObject({
      title: 'Leave revoked',
      body: '14 Sep 2026 no longer counts as leave',
    });
    expect(
      pushCopyForEvent('leave.owner_revoked', {
        revokedDates: ['2026-09-14', '2026-09-15'],
        reason: 'Plan changed',
      }),
    ).toMatchObject({
      title: 'Leave revoked',
      body: '14 Sep 2026, 15 Sep 2026 no longer count as leave — Plan changed',
    });
    const long = pushCopyForEvent('leave.owner_revoked', {
      revokedDates: ['2026-09-14'],
      reason: 'R'.repeat(60),
    }).body;
    expect(long).toContain(`${'R'.repeat(40)}…`);
    expect(
      pushCopyForEvent('leave.owner_revoked', { startDate: '2026-09-14' }),
    ).toMatchObject({ title: 'Leave updated', body: '' });
  });

  it('leave.cancelled_by_disable falls back from cancelled dates to the span', () => {
    expect(
      pushCopyForEvent('leave.cancelled_by_disable', {
        cancelledDates: ['2026-09-14'],
      }),
    ).toMatchObject({ title: 'Leave cancelled', body: '14 Sep 2026' });
    expect(
      pushCopyForEvent('leave.cancelled_by_disable', {
        startDate: '2026-09-14',
        endDate: '2026-09-15',
      }).body,
    ).toBe('14–15 Sep 2026');
    expect(pushCopyForEvent('leave.cancelled_by_disable', {}).body).toBe('');
  });

  it('leave.pending_reminder counts requests and degrades on bad count', () => {
    expect(
      pushCopyForEvent('leave.pending_reminder', { pendingCount: 1 }),
    ).toEqual({
      title: 'Pending leave',
      body: '1 leave request waiting for approval.',
      channel: PUSH_CHANNEL.attendance,
      visibility: 'PUBLIC',
    });
    expect(
      pushCopyForEvent('leave.pending_reminder', { pendingCount: 3 }).body,
    ).toBe('3 leave requests waiting for approval.');
    for (const payload of [{}, { pendingCount: -1 }, { pendingCount: 1.5 }]) {
      expect(pushCopyForEvent('leave.pending_reminder', payload)).toMatchObject(
        { title: 'Leave updated', body: '' },
      );
    }
  });
});
