import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../common/validation-pipe-options';
import { UpdateEmploymentDto } from './dto/update-employment.dto';

const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);

async function transform(body: Record<string, unknown>) {
  const dto = (await pipe.transform(body, {
    type: 'body',
    metatype: UpdateEmploymentDto,
  })) as UpdateEmploymentDto;
  return dto;
}

async function statusOf(body: Record<string, unknown>): Promise<number> {
  let thrown: unknown;
  try {
    await transform(body);
  } catch (err) {
    thrown = err;
  }
  return (thrown as { status?: number }).status ?? 0;
}

describe('UpdateEmploymentDto — stricter field shapes at PATCH (422)', () => {
  it.each([
    ['UAN too short', { uanNumber: '12345678901' }, 'uanNumber'],
    ['UAN too long', { uanNumber: '1234567890123' }, 'uanNumber'],
    ['UAN letters', { uanNumber: '12345abcde12' }, 'uanNumber'],
    [
      'bank account too short',
      { bankAccountNumber: '12345678' },
      'bankAccountNumber',
    ],
    [
      'bank account too long',
      { bankAccountNumber: '1234567890123456789' },
      'bankAccountNumber',
    ],
    [
      'bank account letters',
      { bankAccountNumber: '1234567890A' },
      'bankAccountNumber',
    ],
  ])(
    'rejects %s with 422 naming the field, never echoing the value',
    async (_label, body, field) => {
      let thrown: unknown;
      try {
        await transform(body);
      } catch (err) {
        thrown = err;
      }
      expect((thrown as { status?: number }).status).toBe(422);
      const res = (thrown as { getResponse?: () => unknown }).getResponse?.();
      const text = JSON.stringify(res);
      expect(text).toContain(field);
      expect(text).not.toContain(Object.values(body)[0] as string);
    },
  );

  it('accepts the exact UAN 12 digits and bank 9 to 18 digits, trimming padding', async () => {
    await expect(
      transform({
        uanNumber: ' 101234567890 ',
        bankAccountNumber: ' 123456789 ',
      }),
    ).resolves.toMatchObject({
      uanNumber: '101234567890',
      bankAccountNumber: '123456789',
    });
    await expect(
      transform({ bankAccountNumber: '123456789012345678' }),
    ).resolves.toMatchObject({
      bankAccountNumber: '123456789012345678',
    });
  });

  it('accepts null and empty as the clear verb without shape-checking them', async () => {
    await expect(
      transform({
        uanNumber: null,
        bankAccountNumber: '',
        pan: null,
        ifscCode: null,
        esiNumber: null,
      }),
    ).resolves.toBeDefined();
  });

  it('surfaces the shape rejection through ValidationPipe as 422', async () => {
    await expect(statusOf({ uanNumber: 'bad' })).resolves.toBe(422);
    await expect(statusOf({ bankAccountNumber: 'bad' })).resolves.toBe(422);
  });
});
