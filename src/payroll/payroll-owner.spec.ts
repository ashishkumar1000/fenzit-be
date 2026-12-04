import { isAutoApproved } from './payroll-owner';

/**
 * 28-19 — the one decision that lets a run skip the owner's click. If it
 * wrongly says yes, an admin's run reaches the lock unapproved by the owner,
 * so each way of saying no is pinned.
 */
const owner = { userId: 'owner-1', name: 'Asha', disabled: false };

describe('isAutoApproved (28-19)', () => {
  it('approves the run of the enabled owner who started it', () => {
    expect(isAutoApproved(owner, 'owner-1')).toBe(true);
  });

  it('does not approve an admin who is not the owner', () => {
    expect(isAutoApproved(owner, 'admin-2')).toBe(false);
  });

  it('does not approve when ownership moved to someone else while the run was queued', () => {
    expect(isAutoApproved({ ...owner, userId: 'new-owner' }, 'owner-1')).toBe(
      false,
    );
  });

  it('does not approve when the owner was disabled while the run was queued', () => {
    expect(isAutoApproved({ ...owner, disabled: true }, 'owner-1')).toBe(false);
  });

  it('does not approve when the company has no owner', () => {
    expect(isAutoApproved(null, 'owner-1')).toBe(false);
  });

  it('does not approve a run with no actor (system or scheduled)', () => {
    expect(isAutoApproved(owner, null)).toBe(false);
  });
});
