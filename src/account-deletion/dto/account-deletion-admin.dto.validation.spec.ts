import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ListAccountDeletionRequestsQueryDto,
  ResolveAccountDeletionRequestDto,
} from './account-deletion-admin.dto';

async function errorsOf(cls: new () => object, plain: object) {
  return (await validate(plainToInstance(cls, plain))).map((e) => e.property);
}

describe('account deletion admin DTO validation', () => {
  it.each([
    {},
    { status: 'open' },
    { status: 'completed' },
    { status: 'rejected' },
  ])('accepts list query %j', async (plain) => {
    expect(await errorsOf(ListAccountDeletionRequestsQueryDto, plain)).toEqual(
      [],
    );
  });

  it.each([{ status: 'pending' }, { status: '' }, { status: 3 }])(
    'rejects list query %j',
    async (plain) => {
      expect(
        await errorsOf(ListAccountDeletionRequestsQueryDto, plain),
      ).toContain('status');
    },
  );

  it.each([{ action: 'complete' }, { action: 'reject' }])(
    'accepts resolve body %j',
    async (plain) => {
      expect(await errorsOf(ResolveAccountDeletionRequestDto, plain)).toEqual(
        [],
      );
    },
  );

  it.each([{}, { action: 'delete' }, { action: 'COMPLETE' }, { action: 1 }])(
    'rejects resolve body %j',
    async (plain) => {
      expect(await errorsOf(ResolveAccountDeletionRequestDto, plain)).toContain(
        'action',
      );
    },
  );
});
