import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AcknowledgeDto,
  DayStatusesQueryDto,
  ListCorrectionsQueryDto,
  MeDayStatusesQueryDto,
  PutCorrectionDto,
} from './correction.dto';

const EMPLOYEE_ID = 'd0000000-0000-4000-8000-0000000000e1';

async function errorsFor<T extends object>(
  cls: new () => T,
  plain: Record<string, unknown>,
) {
  const instance = plainToInstance(cls, plain) as T;
  return { instance, errors: await validate(instance) };
}

function props(errors: Array<{ property: string }>): string[] {
  return errors.map((e) => e.property);
}

describe('PutCorrectionDto validation', () => {
  const base = { status: 'present', note: 'Corrected missed punch' };

  it('accepts a status arm and trims the note', async () => {
    const { instance, errors } = await errorsFor(PutCorrectionDto, {
      ...base,
      note: '  Corrected missed punch  ',
    });
    expect(errors).toHaveLength(0);
    expect(instance.note).toBe('Corrected missed punch');
  });

  it('accepts a check-in/check-out instant arm', async () => {
    const { errors } = await errorsFor(PutCorrectionDto, {
      checkinAt: '2026-10-02T09:00:00+05:30',
      checkoutAt: '2026-10-02T18:00:00+05:30',
      note: 'forgot to punch',
    });
    expect(errors).toHaveLength(0);
  });

  it('requires a non-empty string note after trim', async () => {
    for (const note of [undefined, '', '   ', 42]) {
      const { errors } = await errorsFor(PutCorrectionDto, {
        ...base,
        note,
      });
      expect(props(errors)).toContain('note');
    }
    const empty = await errorsFor(PutCorrectionDto, { ...base, note: '' });
    expect(
      empty.errors.find((e) => e.property === 'note')?.constraints,
    ).toEqual({ isNotEmpty: 'note is required' });
  });

  it('rejects an unknown status and malformed ISO instants', async () => {
    expect(
      props(
        (await errorsFor(PutCorrectionDto, { ...base, status: 'leave' }))
          .errors,
      ),
    ).toContain('status');
    const badCheckin = await errorsFor(PutCorrectionDto, {
      ...base,
      checkinAt: '02-10-2026',
    });
    expect(
      badCheckin.errors.find((e) => e.property === 'checkinAt')?.constraints,
    ).toEqual({ isDateString: 'checkinAt must be an ISO-8601 instant' });
    const badCheckout = await errorsFor(PutCorrectionDto, {
      ...base,
      checkoutAt: '02-10-2026',
    });
    expect(
      badCheckout.errors.find((e) => e.property === 'checkoutAt')?.constraints,
    ).toEqual({ isDateString: 'checkoutAt must be an ISO-8601 instant' });
  });
});

describe('correction read DTOs', () => {
  it('AcknowledgeDto requires a loose UUID employee and real workDate', async () => {
    expect(
      (
        await errorsFor(AcknowledgeDto, {
          employeeId: EMPLOYEE_ID,
          workDate: '2026-10-02',
        })
      ).errors,
    ).toHaveLength(0);

    const badId = await errorsFor(AcknowledgeDto, {
      employeeId: 'not-a-uuid',
      workDate: '2026-10-02',
    });
    expect(
      badId.errors.find((e) => e.property === 'employeeId')?.constraints,
    ).toEqual({ isUuid: 'employeeId must be a UUID' });

    expect(
      props(
        (
          await errorsFor(AcknowledgeDto, {
            employeeId: EMPLOYEE_ID,
            workDate: '2026-02-30',
          })
        ).errors,
      ),
    ).toContain('workDate');
  });

  it('DayStatusesQueryDto validates employee id and both real dates', async () => {
    expect(
      (
        await errorsFor(DayStatusesQueryDto, {
          employeeId: EMPLOYEE_ID,
          from: '2026-10-01',
          to: '2026-10-31',
        })
      ).errors,
    ).toHaveLength(0);
    const bad = await errorsFor(DayStatusesQueryDto, {
      employeeId: 'bad',
      from: '2026-10-01',
      to: '2026-13-01',
    });
    expect(props(bad.errors)).toEqual(
      expect.arrayContaining(['employeeId', 'to']),
    );
  });

  it('MeDayStatusesQueryDto requires real calendar dates', async () => {
    expect(
      (
        await errorsFor(MeDayStatusesQueryDto, {
          from: '2026-10-01',
          to: '2026-10-01',
        })
      ).errors,
    ).toHaveLength(0);
    expect(
      props(
        (
          await errorsFor(MeDayStatusesQueryDto, {
            from: '2026-02-29',
            to: '2026-10-01',
          })
        ).errors,
      ),
    ).toContain('from');
  });

  it('ListCorrectionsQueryDto accepts an empty query and valid filters', async () => {
    expect((await errorsFor(ListCorrectionsQueryDto, {})).errors).toHaveLength(
      0,
    );
    expect(
      (
        await errorsFor(ListCorrectionsQueryDto, {
          workDate: '2026-10-02',
          cursor: 'abc',
          limit: 20,
        })
      ).errors,
    ).toHaveLength(0);
  });

  it('ListCorrectionsQueryDto coerces limit strings and applies 1..50 bounds', async () => {
    const ok = await errorsFor(ListCorrectionsQueryDto, { limit: '1' });
    expect(ok.errors).toHaveLength(0);
    expect(ok.instance.limit).toBe(1);
    expect(
      (await errorsFor(ListCorrectionsQueryDto, { limit: '50' })).errors,
    ).toHaveLength(0);
    for (const limit of ['0', '51', '1.5', 'abc']) {
      expect(
        props((await errorsFor(ListCorrectionsQueryDto, { limit })).errors),
      ).toContain('limit');
    }
  });

  it('ListCorrectionsQueryDto rejects malformed workDate and non-string cursor', async () => {
    expect(
      props(
        (
          await errorsFor(ListCorrectionsQueryDto, {
            workDate: '2026-02-30',
          })
        ).errors,
      ),
    ).toContain('workDate');
    expect(
      props((await errorsFor(ListCorrectionsQueryDto, { cursor: 42 })).errors),
    ).toContain('cursor');
  });
});
