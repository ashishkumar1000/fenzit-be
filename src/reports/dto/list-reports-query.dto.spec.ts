import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListReportsQueryDto } from './list-reports-query.dto';

async function validateQuery(query: Record<string, unknown>) {
  return validate(plainToInstance(ListReportsQueryDto, query));
}

describe('ListReportsQueryDto — shape-only query constraints', () => {
  it('accepts an empty query and a valid cursor/reportType pair', async () => {
    expect(await validateQuery({})).toHaveLength(0);
    expect(
      await validateQuery({ cursor: 'abc', reportType: 'attendance_report' }),
    ).toHaveLength(0);
  });

  it('trims reportType and cursor', () => {
    const dto = plainToInstance(ListReportsQueryDto, {
      cursor: ' abc ',
      reportType: ' attendance_report ',
    });
    expect(dto.cursor).toBe('abc');
    expect(dto.reportType).toBe('attendance_report');
  });

  it('rejects a reportType longer than the 64-char registry id cap', async () => {
    const errors = await validateQuery({ reportType: 'x'.repeat(65) });
    expect(errors.map((e) => e.property)).toContain('reportType');
  });
});
