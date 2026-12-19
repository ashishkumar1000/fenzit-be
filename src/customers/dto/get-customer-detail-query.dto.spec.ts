import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GetCustomerDetailQueryDto } from './get-customer-detail-query.dto';

describe('GetCustomerDetailQueryDto', () => {
  it('accepts an omitted cursor', async () => {
    const dto = plainToInstance(GetCustomerDetailQueryDto, {});
    expect(await validate(dto)).toEqual([]);
  });

  it('normalises a whitespace cursor to undefined (no malformed-cursor error)', async () => {
    const dto = plainToInstance(GetCustomerDetailQueryDto, {
      cursor: '   ',
    });
    expect(dto.cursor).toBeUndefined();
    expect(await validate(dto)).toEqual([]);
  });

  it('keeps a trimmed cursor', async () => {
    const dto = plainToInstance(GetCustomerDetailQueryDto, {
      cursor: '  abc  ',
    });
    expect(dto.cursor).toBe('abc');
    expect(await validate(dto)).toEqual([]);
  });

  it('refuses a cursor over 512 characters', async () => {
    const dto = plainToInstance(GetCustomerDetailQueryDto, {
      cursor: 'a'.repeat(513),
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(['cursor']);
  });
});
