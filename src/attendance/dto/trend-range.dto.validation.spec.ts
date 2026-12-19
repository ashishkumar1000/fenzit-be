import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TrendRangeDto } from './trend-range.dto';

describe('TrendRangeDto validation', () => {
  async function errorsFor(plain: Record<string, unknown>) {
    const instance = plainToInstance(TrendRangeDto, plain);
    return { instance, errors: await validate(instance) };
  }

  it('accepts a well-formed inclusive range and trims both ends', async () => {
    const { instance, errors } = await errorsFor({
      from: ' 2026-10-23 ',
      to: ' 2026-11-21 ',
    });
    expect(errors).toHaveLength(0);
    expect(instance.from).toBe('2026-10-23');
    expect(instance.to).toBe('2026-11-21');
  });

  it.each(['2026-1-1', '2026/10/23', ''])(
    'rejects malformed end %p with the field-specific message',
    async (bad) => {
      const { errors } = await errorsFor({ from: bad, to: '2026-11-21' });
      expect(errors.find((e) => e.property === 'from')?.constraints).toEqual({
        matches: 'from must be YYYY-MM-DD',
      });
    },
  );

  it('requires both ends and checks the YYYY-MM-DD shape on to', async () => {
    const missing = await errorsFor({});
    expect(missing.errors.map((e) => e.property).sort()).toEqual([
      'from',
      'to',
    ]);
    const badTo = await errorsFor({ from: '2026-10-23', to: '21-11-2026' });
    expect(badTo.errors.find((e) => e.property === 'to')?.constraints).toEqual({
      matches: 'to must be YYYY-MM-DD',
    });
  });

  it('leaves real-date and ordering checks to the service (shape-only gate)', async () => {
    const { errors } = await errorsFor({
      from: '2026-13-01',
      to: '2026-10-01',
    });
    expect(errors).toHaveLength(0);
  });
});
