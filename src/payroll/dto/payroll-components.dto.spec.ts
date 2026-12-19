import { ValidationError, validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  CreateSalaryComponentDto,
  UpdateSalaryComponentDto,
} from './payroll-components.dto';

/**
 * Salary component DTO rules: name trims and stays 1-60 chars, isBasic/active
 * stay strict booleans when present, and absent fields pass through so PATCH
 * treats them as untouched. The service still refuses explicit nulls (no
 * clear verb), which is why the null payloads must reach validation cleanly.
 */
async function validateOf<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
): Promise<ValidationError[]> {
  const instance = plainToInstance(cls as never, payload as never) as T;
  return validate(instance, { whitelist: true });
}

const props = async <T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) => (await validateOf(cls, payload)).map((e) => e.property);

describe('CreateSalaryComponentDto', () => {
  it('accepts a plain name and an optional basic flag', async () => {
    expect(
      await validateOf(CreateSalaryComponentDto, { name: 'Basic' }),
    ).toHaveLength(0);
    expect(
      await validateOf(CreateSalaryComponentDto, {
        name: 'Basic',
        isBasic: true,
      }),
    ).toHaveLength(0);
  });

  it('trims the name before checking empty and length', async () => {
    const dto = plainToInstance(CreateSalaryComponentDto, {
      name: '  Basic Pay  ',
    });
    expect(dto.name).toBe('Basic Pay');
    expect(await validate(dto)).toHaveLength(0);
  });

  it.each(['', '   ', '\t'])('refuses a blank name %p', async (name) => {
    expect(await props(CreateSalaryComponentDto, { name })).toContain('name');
  });

  it('accepts exactly 60 characters and rejects 61', async () => {
    expect(
      await validateOf(CreateSalaryComponentDto, { name: 'a'.repeat(60) }),
    ).toHaveLength(0);
    expect(
      await props(CreateSalaryComponentDto, { name: 'a'.repeat(61) }),
    ).toContain('name');
  });

  it('refuses non-string names and non-boolean isBasic', async () => {
    expect(await props(CreateSalaryComponentDto, { name: 42 })).toContain(
      'name',
    );
    expect(
      await props(CreateSalaryComponentDto, {
        name: 'Basic',
        isBasic: 'yes',
      }),
    ).toContain('isBasic');
  });
});

describe('UpdateSalaryComponentDto', () => {
  it('accepts an empty PATCH (all fields untouched)', async () => {
    expect(await validateOf(UpdateSalaryComponentDto, {})).toHaveLength(0);
  });

  it('trims name and enforces the 60 character cap', async () => {
    const dto = plainToInstance(UpdateSalaryComponentDto, {
      name: '  HRA  ',
    });
    expect(dto.name).toBe('HRA');
    expect(
      await props(UpdateSalaryComponentDto, { name: 'a'.repeat(61) }),
    ).toContain('name');
    expect(await props(UpdateSalaryComponentDto, { name: 5 })).toContain(
      'name',
    );
  });

  it('lets explicit nulls through to the service, which owns the 422', async () => {
    expect(
      await validateOf(UpdateSalaryComponentDto, {
        name: null,
        isBasic: null,
        active: null,
      }),
    ).toHaveLength(0);
  });

  it('rejects non-boolean flags', async () => {
    expect(await props(UpdateSalaryComponentDto, { isBasic: 1 })).toContain(
      'isBasic',
    );
    expect(
      await props(UpdateSalaryComponentDto, { active: 'false' }),
    ).toContain('active');
  });
});
