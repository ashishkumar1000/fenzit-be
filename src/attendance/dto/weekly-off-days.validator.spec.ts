import type { ValidationArguments } from 'class-validator';
import {
  WEEKLY_OFF_DAYS,
  WeeklyOffDaysConstraint,
} from './weekly-off-days.validator';

function args(value: unknown): ValidationArguments {
  return { value } as ValidationArguments;
}

describe('WeeklyOffDaysConstraint', () => {
  const constraint = new WeeklyOffDaysConstraint();

  it('accepts an empty list — a company may have no weekly off', () => {
    expect(constraint.validate([])).toBe(true);
  });

  it('accepts every ISO weekday 1..7 once', () => {
    expect(constraint.validate([...WEEKLY_OFF_DAYS])).toBe(true);
    expect(constraint.validate([6, 7])).toBe(true);
  });

  it.each([undefined, null, '6', 6, {}, { days: [6] }])(
    'rejects non-list value %p with the list message',
    (value) => {
      expect(constraint.validate(value)).toBe(false);
      expect(constraint.defaultMessage(args(value))).toBe(
        'Days must be a list of weekday numbers, for example [6, 7]',
      );
    },
  );

  it.each([[[0]], [[8]], [[-1]], [[1.5]], [['6']], [[null]]])(
    'rejects out-of-vocabulary day list %p with the day message',
    (value) => {
      expect(constraint.validate(value)).toBe(false);
      expect(constraint.defaultMessage(args(value))).toBe(
        'Each day must be a whole number from 1 (Monday) to 7 (Sunday)',
      );
    },
  );

  it('rejects duplicate weekdays with the duplicate message', () => {
    expect(constraint.validate([6, 6])).toBe(false);
    expect(constraint.validate([1, 2, 1])).toBe(false);
    expect(constraint.defaultMessage(args([6, 6]))).toBe(
      'Each day can be listed only once',
    );
  });

  it('falls back to the generic message for valid values and missing args', () => {
    expect(constraint.defaultMessage(args([6, 7]))).toBe('Days are not valid');
    expect(constraint.defaultMessage(undefined)).toBe(
      'Days must be a list of weekday numbers, for example [6, 7]',
    );
  });
});
