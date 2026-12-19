import { HttpException, UnprocessableEntityException } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { ISSUE_MAX_CHARS, NOT_IMPORTED } from './employee-import-plan';
import { errorTag, plainIssue } from './employee-import-errors';

describe('employee import plain-English issues', () => {
  describe('plainIssue — HTTP errors', () => {
    it('maps a forbidden mobile refusal to the Q-5 copy', () => {
      const err = new HttpException(
        {
          error_code: ErrorCode.FORBIDDEN,
          message: 'You do not have permission',
        },
        403,
      );
      expect(plainIssue(err)).toBe('This mobile number cannot be used.');
    });

    it('returns the validation message, joining a string array and dropping non-strings', () => {
      const err = new HttpException(
        {
          error_code: ErrorCode.VALIDATION_ERROR,
          message: ['Bad', 42, 'file'],
        },
        400,
      );
      expect(plainIssue(err)).toBe('Bad file');
    });

    it('caps a long HTTP message and falls back when no message is usable', () => {
      const long = new HttpException(
        { message: 'x'.repeat(ISSUE_MAX_CHARS + 20) },
        400,
      );
      expect(plainIssue(long)).toBe('x'.repeat(ISSUE_MAX_CHARS));

      expect(plainIssue(new HttpException({ message: [] }, 400))).toBe(
        NOT_IMPORTED,
      );
      expect(
        plainIssue(new HttpException({ message: { bad: true } }, 400)),
      ).toBe(NOT_IMPORTED);
      expect(plainIssue(new HttpException('plain string', 400))).toBe(
        NOT_IMPORTED,
      );
      expect(
        plainIssue(new UnprocessableEntityException({ message: '' })),
      ).toBe(NOT_IMPORTED);
    });
  });

  describe('plainIssue — database errors', () => {
    it('uses the trigger hint first for an attendance assignment gap', () => {
      expect(
        plainIssue({
          code: '23514',
          constraint: 'memberships_exit_not_before_join_check',
          hint: 'ATTENDANCE_ASSIGNMENT_GAP',
        }),
      ).toBe('Please select an office for this employee first.');
    });

    it.each([
      [
        'memberships_exit_not_before_join_check',
        "The employee's last working date cannot be before their joining date.",
      ],
      [
        'memberships_exit_needs_join_check',
        'Please enter the joining date before adding an exit date.',
      ],
      [
        'some_other_check',
        "These details do not follow your company's office or date rules. Please correct them and upload again.",
      ],
    ])('maps check %s', (constraint, expected) => {
      expect(plainIssue({ code: '23514', constraint })).toBe(expected);
    });

    it('maps a unique violation by constraint name', () => {
      expect(
        plainIssue({
          code: '23505',
          constraint: 'memberships_tenant_employee_code_key',
        }),
      ).toBe('This employee ID is already being used in your company.');
      expect(plainIssue({ code: '23505', constraint: 'other_key' })).toBe(
        'These employee details match an existing record. Please check the mobile number and employee ID.',
      );
    });

    it('falls back safely without leaking database detail text', () => {
      expect(plainIssue({ code: 'XX000', detail: 'PAN ABCDE1234F' })).toBe(
        'We could not add this employee. Please correct the details and upload again.',
      );
      expect(plainIssue(new Error('raw failure'))).toBe(
        'We could not add this employee. Please correct the details and upload again.',
      );
    });
  });

  describe('errorTag', () => {
    it('returns the stable code or constraint name only', () => {
      expect(
        errorTag({
          code: '23505',
          constraint: 'memberships_tenant_employee_code_key',
        }),
      ).toBe('23505:memberships_tenant_employee_code_key');
      expect(errorTag({ code: '23505' })).toBe('23505');
      expect(
        errorTag({ constraint: 'memberships_exit_needs_join_check' }),
      ).toBe('memberships_exit_needs_join_check');
      expect(errorTag(new Error('boom'))).toBe('unknown');
      expect(errorTag({ code: 42, constraint: 7 })).toBe('unknown');
    });
  });
});
