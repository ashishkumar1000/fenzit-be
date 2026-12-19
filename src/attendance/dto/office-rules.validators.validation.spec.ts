import type { ValidationArguments } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  OfficeEndTimeAfterStartConstraint,
  OfficeHalfLessThanFullConstraint,
} from './office-rules.validators';
import { UpdateOfficeDto } from './update-office.dto';

function rulesArgs(object: Record<string, unknown>): ValidationArguments {
  return { object } as ValidationArguments;
}

describe('office rules cross-field validators', () => {
  const endAfterStart = new OfficeEndTimeAfterStartConstraint();
  const halfLessThanFull = new OfficeHalfLessThanFullConstraint();

  it('endTime > startTime passes and equal/earlier fails', () => {
    expect(
      endAfterStart.validate(
        undefined,
        rulesArgs({ startTime: '10:00', endTime: '18:00' }),
      ),
    ).toBe(true);
    expect(
      endAfterStart.validate(
        undefined,
        rulesArgs({ startTime: '10:00', endTime: '10:00' }),
      ),
    ).toBe(false);
    expect(
      endAfterStart.validate(
        undefined,
        rulesArgs({ startTime: '18:00', endTime: '09:00' }),
      ),
    ).toBe(false);
  });

  it('endAfterStart skips when either partner field is absent', () => {
    expect(
      endAfterStart.validate(undefined, rulesArgs({ startTime: '10:00' })),
    ).toBe(true);
    expect(
      endAfterStart.validate(undefined, rulesArgs({ endTime: '18:00' })),
    ).toBe(true);
    expect(endAfterStart.validate(undefined, rulesArgs({}))).toBe(true);
    expect(endAfterStart.defaultMessage()).toBe(
      'endTime must be after startTime (same-day HH:mm)',
    );
  });

  it('halfDayHours < fullDayHours passes and equal/greater fails', () => {
    expect(
      halfLessThanFull.validate(
        undefined,
        rulesArgs({ fullDayHours: 8, halfDayHours: 4 }),
      ),
    ).toBe(true);
    expect(
      halfLessThanFull.validate(
        undefined,
        rulesArgs({ fullDayHours: 8, halfDayHours: 8 }),
      ),
    ).toBe(false);
    expect(
      halfLessThanFull.validate(
        undefined,
        rulesArgs({ fullDayHours: 8, halfDayHours: 9 }),
      ),
    ).toBe(false);
  });

  it('halfLessThanFull skips when either partner field is absent', () => {
    expect(
      halfLessThanFull.validate(undefined, rulesArgs({ fullDayHours: 8 })),
    ).toBe(true);
    expect(
      halfLessThanFull.validate(undefined, rulesArgs({ halfDayHours: 4 })),
    ).toBe(true);
    expect(halfLessThanFull.validate(undefined, rulesArgs({}))).toBe(true);
    expect(halfLessThanFull.defaultMessage()).toBe(
      'halfDayHours must be less than fullDayHours',
    );
  });
});

describe('UpdateOfficeDto validation', () => {
  async function errorsFor(plain: Record<string, unknown>) {
    const instance = plainToInstance(UpdateOfficeDto, plain);
    return { instance, errors: await validate(instance) };
  }

  it('trims the office name and rejects a whitespace-only name', async () => {
    const trimmed = await errorsFor({ name: '  Andheri West  ' });
    expect(trimmed.instance.name).toBe('Andheri West');
    expect(trimmed.errors).toHaveLength(0);

    const blank = await errorsFor({ name: '   ' });
    expect(blank.errors.map((e) => e.property)).toContain('name');
  });

  it('rejects an end time before or equal to the start time with the plain message', async () => {
    const { errors } = await errorsFor({
      startTime: '18:00',
      endTime: '09:00',
    });
    expect(errors.find((e) => e.property === 'endTime')?.constraints).toEqual({
      officeEndTimeAfterStart:
        'endTime must be after startTime (same-day HH:mm)',
    });
  });

  it('skips the cross-field end-time rule when startTime is not sent', async () => {
    const { errors } = await errorsFor({ endTime: '09:00' });
    expect(errors).toHaveLength(0);
  });

  it('rejects halfDayHours >= fullDayHours with the plain message', async () => {
    const { errors } = await errorsFor({
      fullDayHours: 8,
      halfDayHours: 8,
    });
    expect(
      errors.find((e) => e.property === 'halfDayHours')?.constraints,
    ).toEqual({
      officeHalfLessThanFull: 'halfDayHours must be less than fullDayHours',
    });
  });

  it('skips the half/full rule when only halfDayHours is sent', async () => {
    const { errors } = await errorsFor({ halfDayHours: 4 });
    expect(errors).toHaveLength(0);
  });
});
