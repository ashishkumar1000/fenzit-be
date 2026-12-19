import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { PayrollAuditService } from './payroll-audit.service';
import { PayrollConfigController } from './payroll-config.controller';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import { PayrollOffCycleController } from './payroll-offcycle.controller';
import { PayrollPayslipsController } from './payroll-payslips.controller';
import { PayrollRunController } from './payroll-run.controller';
import { PayrollSettingsService } from './payroll-settings.service';
import { PayrollStatutoryController } from './payroll-statutory.controller';

// Nest route metadata keys (string literals, as in
// me-attendance.controller.spec.ts's metadata-reflection style).
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

type Route = { method: RequestMethod; path: string };

/** The controller classes mounted at @Controller('payroll') itself. */
const PAYROLL_CONTROLLERS = [
  PayrollConfigController,
  PayrollOffCycleController,
  PayrollPayslipsController,
  PayrollRunController,
  PayrollStatutoryController,
] as const;

/** Every handler a controller registers, read from its own metadata. */
function registeredRoutes(controller: { prototype: object }): Route[] {
  const proto = controller.prototype as unknown as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => typeof proto[name] === 'function')
    .flatMap((name) => {
      const handler = proto[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as
        string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        RequestMethod | undefined;
      return typeof path !== 'string' || typeof method !== 'number'
        ? []
        : [{ method, path }];
    });
}

function handlerNamed(controller: object, name: string): object {
  return (controller as unknown as Record<string, object>)[name];
}

/**
 * Story 28-6: the salary calendar and the state-rules flag are gone for
 * good. The four legacy routes used to answer empty/410 while the console
 * caught up; now they must not be registered at all, so an old caller gets
 * a plain 404 — and the routes that do the work must still be there.
 */
describe('PayrollConfigController — the routes that survive 28-6', () => {
  it('is mounted at /payroll', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PayrollConfigController)).toBe(
      'payroll',
    );
  });

  it('registers exactly the settings, month, lock and audit routes', () => {
    expect(
      registeredRoutes(PayrollConfigController).sort((a, b) =>
        `${a.method}:${a.path}`.localeCompare(`${b.method}:${b.path}`),
      ),
    ).toEqual([
      { method: RequestMethod.GET, path: 'audit' },
      { method: RequestMethod.GET, path: 'months/:month' },
      { method: RequestMethod.GET, path: 'months/:month/lock' },
      { method: RequestMethod.GET, path: 'settings' },
      { method: RequestMethod.POST, path: 'months/:month/lock' },
      { method: RequestMethod.PUT, path: 'settings' },
    ]);
  });

  it.each(['calendar', 'state-rules'])(
    'no controller under /payroll serves %s any more — an old console gets 404, not an empty answer',
    (removedPath) => {
      const hits = PAYROLL_CONTROLLERS.flatMap((controller) =>
        registeredRoutes(controller)
          .filter((route) => route.path === removedPath)
          .map((route) => `${controller.name} ${route.method}:${route.path}`),
      );
      expect(hits).toEqual([]);
    },
  );

  it.each(['listCalendar', 'saveCalendar', 'readStateRules', 'saveStateRules'])(
    'no longer has the %s handler',
    (handler) => {
      for (const controller of PAYROLL_CONTROLLERS) {
        expect(
          typeof (controller.prototype as unknown as Record<string, unknown>)[
            handler
          ],
        ).toBe('undefined');
      }
    },
  );

  it.each([
    'getSettings',
    'saveSettings',
    'monthStatus',
    'lock',
    'getLock',
    'audit',
  ])('%s still needs payroll.config and answers 200', (handler) => {
    const target = handlerNamed(PayrollConfigController.prototype, handler);

    expect(Reflect.getMetadata(CAN_KEY, target)).toEqual(['payroll.config']);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
  });

  it('still delegates each surviving route to its service, user and month included', async () => {
    const settings = {
      get: jest.fn().mockResolvedValue('settings'),
      saveDivisor: jest.fn().mockResolvedValue('saved-settings'),
    };
    const months = { monthStatus: jest.fn().mockResolvedValue('month') };
    const lock = {
      lock: jest.fn().mockResolvedValue('locked'),
      get: jest.fn().mockResolvedValue('receipt'),
    };
    const audit = { list: jest.fn().mockResolvedValue('trail') };
    const c = new PayrollConfigController(
      settings as unknown as PayrollSettingsService,
      months as unknown as PayrollMonthStatusService,
      lock as unknown as PayrollLockService,
      audit as unknown as PayrollAuditService,
    );
    const user = { userId: 'admin-1', tenantId: 'tenant-1' };

    await expect(c.getSettings(user as never)).resolves.toBe('settings');
    await expect(
      c.saveSettings(user as never, { divisorConvention: 'fixed-30' } as never),
    ).resolves.toBe('saved-settings');
    expect(settings.saveDivisor).toHaveBeenCalledWith(user, 'fixed-30');
    await expect(c.monthStatus(user as never, '2026-11')).resolves.toBe(
      'month',
    );
    await expect(c.lock(user as never, '2026-11')).resolves.toBe('locked');
    await expect(c.getLock(user as never, '2026-11')).resolves.toBe('receipt');
    await expect(c.audit(user as never)).resolves.toBe('trail');

    expect(settings.get).toHaveBeenCalledWith(user);
    expect(months.monthStatus).toHaveBeenCalledWith(user, '2026-11');
    expect(lock.lock).toHaveBeenCalledWith(user, '2026-11');
    expect(lock.get).toHaveBeenCalledWith(user, '2026-11');
    expect(audit.list).toHaveBeenCalledWith(user);
  });

  it('constructs with its four services (no leftover legacy dependency)', () => {
    const c = new PayrollConfigController(
      {} as PayrollSettingsService,
      {} as PayrollMonthStatusService,
      {} as PayrollLockService,
      {} as PayrollAuditService,
    );
    expect(c).toBeInstanceOf(PayrollConfigController);
  });
});
