import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { UpdateCompanyDto } from './update-company.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(UpdateCompanyDto, input);
  return validate(dto);
}

function fields(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('UpdateCompanyDto', () => {
  it('accepts an empty patch (records no change)', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('trims companyName', () => {
    const dto = plainToInstance(UpdateCompanyDto, {
      companyName: '  Acme Services  ',
    });
    expect(dto.companyName).toBe('Acme Services');
  });

  it('trims address and upiVpa, turning an empty string into null', () => {
    const cleared = plainToInstance(UpdateCompanyDto, {
      address: '   ',
      upiVpa: '',
    });
    expect(cleared.address).toBeNull();
    expect(cleared.upiVpa).toBeNull();

    const filled = plainToInstance(UpdateCompanyDto, {
      address: '  12 MG Road  ',
      upiVpa: '  acme@upi  ',
    });
    expect(filled.address).toBe('12 MG Road');
    expect(filled.upiVpa).toBe('acme@upi');
  });

  it('trims and upper-cases GSTIN, treating blank as a clear', () => {
    const upper = plainToInstance(UpdateCompanyDto, {
      gstin: ' 29abcde1234f1z5 ',
    });
    expect(upper.gstin).toBe('29ABCDE1234F1Z5');
    const blank = plainToInstance(UpdateCompanyDto, { gstin: '   ' });
    expect(blank.gstin).toBeNull();
  });

  it('keeps null as null for nullable fields', () => {
    const dto = plainToInstance(UpdateCompanyDto, {
      address: null,
      upiVpa: null,
      gstin: null,
    });
    expect(dto.address).toBeNull();
    expect(dto.upiVpa).toBeNull();
    expect(dto.gstin).toBeNull();
  });

  it.each([
    ['blank companyName', { companyName: '   ' }, 'companyName'],
    [
      'companyName over 120 chars',
      { companyName: 'a'.repeat(121) },
      'companyName',
    ],
    ['address over 500 chars', { address: 'a'.repeat(501) }, 'address'],
    ['upiVpa over 100 chars', { upiVpa: 'a'.repeat(101) }, 'upiVpa'],
    ['malformed GSTIN', { gstin: 'NOT-A-GSTIN' }, 'gstin'],
    ['empty business types', { businessTypeCodes: [] }, 'businessTypeCodes'],
    [
      'more than 10 business types',
      {
        businessTypeCodes: Array.from({ length: 11 }, (_, i) => `type_${i}`),
      },
      'businessTypeCodes',
    ],
    [
      'duplicate business types',
      { businessTypeCodes: ['ac_hvac', 'ac_hvac'] },
      'businessTypeCodes',
    ],
    [
      'malformed business type code',
      { businessTypeCodes: ['AC HVAC'] },
      'businessTypeCodes',
    ],
  ])('refuses %s', async (_label, input, field) => {
    expect(fields(await errorsFor(input))).toContain(field);
  });

  it('accepts up to 10 valid business type codes', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `type_${i}`);
    expect(await errorsFor({ businessTypeCodes: codes })).toEqual([]);
  });
});
