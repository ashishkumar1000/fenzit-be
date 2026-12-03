import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { PayrollOffCycleController } from './payroll-offcycle.controller';
import type { PayrollOffCycleService } from './payroll-offcycle.service';
import type { PayrollOffCycleCancelService } from './offcycle-cancel.service';
import type { PayrollOffCycleRepeatCancelService } from './offcycle-repeat-cancel.service';
import type { PayrollOffCycleRepeatService } from './offcycle-repeat.service';
import type { PayrollOffCycleUpdateService } from './offcycle-update.service';
import { adminUser } from './offcycle-test-builder';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';

const line = { id: 'line-1' };
const batch = { lines: [line] };

function controller() {
  const single = { create: jest.fn().mockResolvedValue(line) };
  const repeat = { create: jest.fn().mockResolvedValue(batch) };
  const repeatCancel = { cancelGroup: jest.fn().mockResolvedValue(undefined) };
  const c = new PayrollOffCycleController(
    single as unknown as PayrollOffCycleService,
    {} as PayrollOffCycleUpdateService,
    {} as PayrollOffCycleCancelService,
    repeat as unknown as PayrollOffCycleRepeatService,
    repeatCancel as unknown as PayrollOffCycleRepeatCancelService,
  );
  return { c, single, repeat, repeatCancel };
}

const baseDto = {
  membershipId: '22222222-2222-4222-8222-222222222221',
  month: '2026-12',
  label: 'Loan EMI',
  amount: 100,
};

describe('PayrollOffCycleController — repeat dispatch (28-10)', () => {
  it('sends a single add to the staging service', async () => {
    const { c, single, repeat } = controller();
    await expect(c.create(adminUser, baseDto as never)).resolves.toBe(line);
    expect(single.create).toHaveBeenCalledWith(adminUser, baseDto);
    expect(repeat.create).not.toHaveBeenCalled();
  });

  it.each([2, 12])(
    'sends repeatMonths: %i to the repeat service',
    async (repeatMonths) => {
      const { c, single, repeat } = controller();
      const dto = { ...baseDto, repeatMonths };
      await expect(c.create(adminUser, dto as never)).resolves.toBe(batch);
      expect(repeat.create).toHaveBeenCalledWith(adminUser, dto);
      expect(single.create).not.toHaveBeenCalled();
    },
  );

  it('treats repeatMonths: null as the single-line path', async () => {
    const { c, single, repeat } = controller();
    await c.create(adminUser, { ...baseDto, repeatMonths: null } as never);
    expect(single.create).toHaveBeenCalledTimes(1);
    expect(repeat.create).not.toHaveBeenCalled();
  });

  it('registers the repeat-group DELETE and delegates with the group id', async () => {
    const { c, repeatCancel } = controller();
    const handler = (
      PayrollOffCycleController.prototype as unknown as Record<string, object>
    )['cancelRepeatGroup'];
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      'off-cycle-lines/repeat-groups/:groupId',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.DELETE,
    );
    await c.cancelRepeatGroup(adminUser, 'group-1');
    expect(repeatCancel.cancelGroup).toHaveBeenCalledWith(adminUser, 'group-1');
  });
});
