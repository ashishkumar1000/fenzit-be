import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { ReverseQueryDto } from './reverse-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(ReverseQueryDto, input);
  return validate(dto);
}

function fields(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('ReverseQueryDto', () => {
  it('converts numeric strings into numbers', async () => {
    const dto = plainToInstance(ReverseQueryDto, {
      lat: '19.1364',
      lng: '72.8296',
    });
    expect(dto.lat).toBe(19.1364);
    expect(dto.lng).toBe(72.8296);
    expect(await validate(dto)).toEqual([]);
  });

  it('keeps actual numbers and accepts the coordinate bounds exactly', async () => {
    expect(await errorsFor({ lat: -90, lng: 180 })).toEqual([]);
    expect(await errorsFor({ lat: 90, lng: -180 })).toEqual([]);
  });

  it('treats an empty or whitespace string as missing, never 0,0', async () => {
    const dto = plainToInstance(ReverseQueryDto, { lat: '  ', lng: '' });
    expect(dto.lat).toBeUndefined();
    expect(dto.lng).toBeUndefined();
    expect(fields(await validate(dto))).toEqual(
      expect.arrayContaining(['lat', 'lng']),
    );
  });

  it('leaves a non-numeric string as a string, rejected by validation', async () => {
    const dto = plainToInstance(ReverseQueryDto, { lat: 'north', lng: 'east' });
    expect(dto.lat).toBe('north');
    expect(fields(await validate(dto))).toEqual(
      expect.arrayContaining(['lat', 'lng']),
    );
  });

  it.each([
    ['latitude over 90', { lat: '90.0001', lng: '0' }, 'lat'],
    ['latitude under -90', { lat: '-90.0001', lng: '0' }, 'lat'],
    ['longitude over 180', { lat: '0', lng: '180.0001' }, 'lng'],
    ['longitude under -180', { lat: '0', lng: '-180.0001' }, 'lng'],
    ['missing latitude', { lng: '72' }, 'lat'],
    ['missing longitude', { lat: '19' }, 'lng'],
  ])('refuses %s', async (_label, input, field) => {
    expect(fields(await errorsFor(input))).toContain(field);
  });
});
