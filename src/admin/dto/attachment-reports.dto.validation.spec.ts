import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ListAttachmentReportsQueryDto,
  ResolveAttachmentReportDto,
} from './attachment-reports.dto';

async function errorsOf(cls: new () => object, plain: object) {
  const errors = await validate(plainToInstance(cls, plain));
  return errors.map((e) => e.property);
}

describe('attachment report DTO validation', () => {
  it.each([
    {},
    { status: 'open' },
    { status: 'hidden' },
    { status: 'dismissed' },
  ])('accepts list query %j', async (plain) => {
    expect(await errorsOf(ListAttachmentReportsQueryDto, plain)).toEqual([]);
  });

  it.each([{ status: 'closed' }, { status: '' }, { status: 1 }])(
    'rejects list query %j',
    async (plain) => {
      expect(await errorsOf(ListAttachmentReportsQueryDto, plain)).toContain(
        'status',
      );
    },
  );

  it.each([{ action: 'hide' }, { action: 'dismiss' }])(
    'accepts resolve body %j',
    async (plain) => {
      expect(await errorsOf(ResolveAttachmentReportDto, plain)).toEqual([]);
    },
  );

  it.each([{}, { action: 'delete' }, { action: 'HIDE' }, { action: true }])(
    'rejects resolve body %j',
    async (plain) => {
      expect(await errorsOf(ResolveAttachmentReportDto, plain)).toContain(
        'action',
      );
    },
  );
});
