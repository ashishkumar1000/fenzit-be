import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe-options';
import { UpdateProfileDto } from './update-profile.dto';

/**
 * The global pipe's behaviour is part of the API contract: unknown keys are
 * stripped, so the fields a person must never write (PAN, bank, employee code,
 * role) can never reach the service even if a tampered body carries them.
 */
const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);

async function transform(body: Record<string, unknown>) {
  const result: unknown = await pipe.transform(body, {
    type: 'body',
    metatype: UpdateProfileDto,
  });
  return result as Record<string, unknown>;
}

describe('UpdateProfileDto', () => {
  it('strips every field outside the self-service allow-list', async () => {
    const dto = await transform({
      name: 'Ravi K',
      pan: 'ABCDE1234F',
      bankAccountNumber: '123456789012',
      employeeCode: 'EMP-009',
      role: 'company_admin',
      joinDate: '2020-01-01',
    });

    expect(dto).toEqual({ name: 'Ravi K' });
  });

  it('accepts a personal work field and a name together', async () => {
    const dto = await transform({ name: 'Ravi K', fatherName: 'Ramesh' });
    expect(dto).toEqual({ name: 'Ravi K', fatherName: 'Ramesh' });
  });

  it('lowercases and trims the email, and turns a blank into a clear', async () => {
    expect(await transform({ email: '  Ravi@Example.COM ' })).toEqual({
      email: 'ravi@example.com',
    });
    expect(await transform({ email: '' })).toEqual({ email: null });
  });

  it('rejects a malformed email', async () => {
    await expect(transform({ email: 'not-an-email' })).rejects.toHaveProperty(
      'status',
      422,
    );
  });

  it('rejects a blank display name but allows the field to be absent', async () => {
    await expect(transform({ name: '' })).rejects.toHaveProperty('status', 422);
    await expect(transform({ email: 'a@b.co' })).resolves.toEqual({
      email: 'a@b.co',
    });
  });

  it('rejects a date of birth in the wrong shape and accepts null as a clear', async () => {
    await expect(
      transform({ dateOfBirth: '12-04-1995' }),
    ).rejects.toHaveProperty('status', 422);
    await expect(transform({ dateOfBirth: null })).resolves.toEqual({
      dateOfBirth: null,
    });
  });
});
