import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollEsiController } from './payroll-esi.controller';
import type { PayrollEsiConfigService } from './esi-config.service';
import type { PayrollEsiExclusionService } from './esi-exclusion.service';
import type { PayrollEsiMcExportService } from './esi-mc-export.service';

/**
 * PayrollEsiController delegation: every route passes the current user (and
 * path/body/query arguments) straight to its service, and the MC export
 * streams the built .xls with its filename, row count and URI-encoded
 * warnings header — never sending a partial reply on failure.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup() {
  const config = {
    list: jest.fn().mockResolvedValue('config-list'),
    save: jest.fn().mockResolvedValue('config-saved'),
  };
  const exclusion = {
    list: jest.fn().mockResolvedValue('exclusions'),
    read: jest.fn().mockResolvedValue('exclusion'),
    save: jest.fn().mockResolvedValue('exclusion-saved'),
  };
  const mcExport = {
    build: jest.fn().mockResolvedValue({
      file: Buffer.from('xls-bytes'),
      filename: 'esic-mc-2026-10.xls',
      rows: 2,
      warnings: ['Left out — bad IP'],
    }),
  };
  const controller = new PayrollEsiController(
    config as unknown as PayrollEsiConfigService,
    exclusion as unknown as PayrollEsiExclusionService,
    mcExport as unknown as PayrollEsiMcExportService,
  );
  return { controller, config, exclusion, mcExport };
}

function reply() {
  const r = {
    type: jest.fn(),
    header: jest.fn(),
    send: jest.fn(),
  };
  r.type.mockReturnValue(r);
  r.header.mockReturnValue(r);
  return r;
}

describe('PayrollEsiController — delegation', () => {
  it('delegates esi-config list and save with the current user and dto', async () => {
    const { controller, config } = setup();
    const dto = { effectiveFrom: '2026-12-01' };
    await expect(controller.list(user)).resolves.toBe('config-list');
    await expect(controller.save(user, dto as never)).resolves.toBe(
      'config-saved',
    );
    expect(config.list).toHaveBeenCalledWith(user);
    expect(config.save).toHaveBeenCalledWith(user, dto);
  });

  it('delegates exclusions list, read and save with userId and dto', async () => {
    const { controller, exclusion } = setup();
    const dto = { excluded: true };
    await expect(controller.listExclusions(user)).resolves.toBe('exclusions');
    await expect(controller.readExclusion(user, 'u1')).resolves.toBe(
      'exclusion',
    );
    await expect(
      controller.saveExclusion(user, 'u1', dto as never),
    ).resolves.toBe('exclusion-saved');
    expect(exclusion.list).toHaveBeenCalledWith(user);
    expect(exclusion.read).toHaveBeenCalledWith(user, 'u1');
    expect(exclusion.save).toHaveBeenCalledWith(user, 'u1', dto);
  });
});

describe('PayrollEsiController.mcExport', () => {
  it('streams the .xls with filename, row count and encoded warnings', async () => {
    const { controller, mcExport } = setup();
    const r = reply();
    await controller.mcExport(user, '2026-10', r as never);
    expect(mcExport.build).toHaveBeenCalledWith(user, '2026-10');
    expect(r.type).toHaveBeenCalledWith('application/vnd.ms-excel');
    expect(r.header).toHaveBeenCalledWith(
      'content-disposition',
      'attachment; filename="esic-mc-2026-10.xls"',
    );
    expect(r.header).toHaveBeenCalledWith('cache-control', 'no-store');
    expect(r.header).toHaveBeenCalledWith('x-esi-mc-rows', '2');
    expect(r.header).toHaveBeenCalledWith(
      'x-esi-mc-warnings',
      encodeURIComponent(JSON.stringify(['Left out — bad IP'])),
    );
    expect(r.send).toHaveBeenCalledWith(Buffer.from('xls-bytes'));
  });

  it('surfaces a build refusal without writing headers or sending a body', async () => {
    const { controller, mcExport } = setup();
    mcExport.build.mockRejectedValue(new Error('no slips'));
    const r = reply();
    await expect(
      controller.mcExport(user, '2026-10', r as never),
    ).rejects.toThrow('no slips');
    expect(r.type).not.toHaveBeenCalled();
    expect(r.send).not.toHaveBeenCalled();
  });

  it('encodes warnings so the header stays ASCII-safe', async () => {
    const { controller, mcExport } = setup();
    mcExport.build.mockResolvedValue({
      file: Buffer.from('x'),
      filename: 'a.xls',
      rows: 0,
      warnings: ['₹ and (parens)', 'a;b'],
    });
    const r = reply();
    await controller.mcExport(user, '2026-10', r as never);
    const encoded = r.header.mock.calls.find(
      (c) => c[0] === 'x-esi-mc-warnings',
    )?.[1] as string;
    expect(decodeURIComponent(encoded)).toBe(
      JSON.stringify(['₹ and (parens)', 'a;b']),
    );
  });
});
