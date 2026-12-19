import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  DIVISOR_CONVENTIONS,
  PutPayrollSettingsDto,
  REMINDER_PHASES,
} from './payroll-settings.dto';

/**
 * Payroll settings DTOs: the divisor convention is trimmed text the service
 * validates against the three legal values, and the view models expose the
 * documented nullable fields for a never-run company.
 */
describe('PutPayrollSettingsDto', () => {
  it('trims the divisor convention before the service sees it', async () => {
    const dto = plainToInstance(PutPayrollSettingsDto, {
      divisorConvention: '  fixed-30  ',
    });
    expect(dto.divisorConvention).toBe('fixed-30');
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
  });

  it('refuses a non-string divisor', async () => {
    const dto = plainToInstance(PutPayrollSettingsDto, {
      divisorConvention: 26,
    });
    expect(
      (await validate(dto, { whitelist: true })).map((e) => e.property),
    ).toContain('divisorConvention');
  });

  it('exposes the three divisor conventions and three reminder phases', () => {
    expect(DIVISOR_CONVENTIONS).toEqual(['calendar', 'fixed-30', 'fixed-26']);
    expect(REMINDER_PHASES).toEqual(['due', 'awaitingLock', 'overdue']);
  });
});
