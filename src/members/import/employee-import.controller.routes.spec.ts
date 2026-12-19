import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { CAN_KEY } from '../../common/decorators/can.decorator';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { EmployeeImportController } from './employee-import.controller';
import type { EmployeeImportCommitService } from './employee-import-commit.service';
import type { EmployeeImportCheckService } from './employee-import.check.service';
import type { EmployeeImportErrorsService } from './employee-import-errors.service';
import type { EmployeeImportHistoryService } from './employee-import-history.service';
import type { EmployeeImportService } from './employee-import.service';
import type { EmployeeImportUndoService } from './employee-import-undo.service';
import { ImportFileError } from './employee-import.parse';
import {
  EMPLOYEE_TEMPLATE_FILENAME,
  EMPLOYEE_TEMPLATE_MIME,
} from './employee-import.template';
import {
  FAILED_ROWS_FILENAME,
  FAILED_ROWS_MIME,
} from './employee-import-failed-rows';
import { ERROR_ROWS_FILENAME } from './employee-import-error-rows';

const admin: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

type Services = {
  importService: Partial<EmployeeImportService>;
  checkService: Partial<EmployeeImportCheckService>;
  commitService: Partial<EmployeeImportCommitService>;
  undoService: Partial<EmployeeImportUndoService>;
  errorsService: Partial<EmployeeImportErrorsService>;
  historyService: Partial<EmployeeImportHistoryService>;
};

function controllerWith(overrides: Partial<Services> = {}) {
  return new EmployeeImportController(
    (overrides.importService ?? {}) as EmployeeImportService,
    (overrides.checkService ?? {}) as EmployeeImportCheckService,
    (overrides.commitService ?? {}) as EmployeeImportCommitService,
    (overrides.undoService ?? {}) as EmployeeImportUndoService,
    (overrides.errorsService ?? {}) as EmployeeImportErrorsService,
    (overrides.historyService ?? {}) as EmployeeImportHistoryService,
  );
}

function replyStub() {
  const reply = {
    type: jest.fn(() => reply),
    header: jest.fn(() => reply),
    send: jest.fn(() => reply),
  };
  return reply;
}

const IMPORT_HANDLERS = [
  'downloadTemplate',
  'parse',
  'validate',
  'commit',
  'errorRows',
  'history',
  'failedRows',
  'undo',
  'status',
] as const;

describe('EmployeeImportController — route permissions', () => {
  it('covers every handler on the controller', () => {
    const handlers = Object.getOwnPropertyNames(
      EmployeeImportController.prototype,
    ).filter((name) => name !== 'constructor');
    expect(handlers.sort()).toEqual([...IMPORT_HANDLERS].sort());
  });

  it.each(IMPORT_HANDLERS)('%s requires exactly member.employment', (name) => {
    const handler =
      EmployeeImportController.prototype[
        name as keyof EmployeeImportController
      ];
    expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual([
      'member.employment',
    ]);
  });
});

describe('EmployeeImportController — routes', () => {
  it('downloads the template with the xlsx type and attachment filename', async () => {
    const file = Buffer.from('xlsx');
    const buildTemplate = jest.fn().mockResolvedValue(file);
    const reply = replyStub();

    await controllerWith({ importService: { buildTemplate } }).downloadTemplate(
      admin,
      reply as never,
    );

    expect(buildTemplate).toHaveBeenCalledWith(admin);
    expect(reply.type).toHaveBeenCalledWith(EMPLOYEE_TEMPLATE_MIME);
    expect(reply.header).toHaveBeenCalledWith(
      'content-disposition',
      `attachment; filename="${EMPLOYEE_TEMPLATE_FILENAME}"`,
    );
    expect(reply.send).toHaveBeenCalledWith(file);
  });

  it.each([
    ['a non-buffer body', {} as never, 'text/csv'],
    ['an empty buffer', Buffer.alloc(0), 'text/csv'],
  ])('parse refuses %s with 400 before parsing', async (_label, body, type) => {
    const parseAndValidate = jest.fn();
    const c = controllerWith({ checkService: { parseAndValidate } });

    const err = await c
      .parse(admin, {
        body,
        headers: { 'content-type': type },
      } as never)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      error_code: 'VALIDATION_ERROR',
      message: 'Please upload the completed Excel or CSV file.',
    });
    expect(parseAndValidate).not.toHaveBeenCalled();
  });

  it('parse refuses an unsupported content type before parsing', async () => {
    const parseAndValidate = jest.fn();
    const c = controllerWith({ checkService: { parseAndValidate } });

    const err = await c
      .parse(admin, {
        body: Buffer.from('x'),
        headers: { 'content-type': 'application/pdf' },
      } as never)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      error_code: 'VALIDATION_ERROR',
      message: 'Please upload the Excel template or a CSV file.',
    });
    expect(parseAndValidate).not.toHaveBeenCalled();
  });

  it('parse returns exactly rows, ignoredColumns, results and counts from the check service', async () => {
    const out = {
      rows: [{ rowNumber: 2, values: {}, numericColumns: [] }],
      ignoredColumns: ['Notes'],
      results: [{ rowNumber: 2, status: 'ready', issues: [] }],
      counts: { total: 1, ready: 1, warning: 0, error: 0 },
    };
    const parseAndValidate = jest.fn().mockResolvedValue(out);
    const c = controllerWith({ checkService: { parseAndValidate } });
    const file = Buffer.from('a,b');
    const contentType = 'text/csv; charset=utf-8';

    await expect(
      c.parse(admin, {
        body: file,
        headers: { 'content-type': contentType },
      } as never),
    ).resolves.toEqual({
      rows: out.rows,
      ignoredColumns: out.ignoredColumns,
      results: out.results,
      counts: out.counts,
    });
    expect(parseAndValidate).toHaveBeenCalledWith(admin, file, contentType);
  });

  it('parse maps an ImportFileError to 400 with its stable code and message', async () => {
    const parseAndValidate = jest
      .fn()
      .mockRejectedValue(
        new ImportFileError('OLD_TEMPLATE', 'This is an old template.'),
      );
    const c = controllerWith({ checkService: { parseAndValidate } });

    const err = await c
      .parse(admin, {
        body: Buffer.from('x'),
        headers: { 'content-type': 'text/csv' },
      } as never)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      error_code: 'VALIDATION_ERROR',
      message: 'This is an old template.',
      code: 'OLD_TEMPLATE',
    });
  });

  it('parse rethrows an unexpected error untouched', async () => {
    const boom = new Error('boom');
    const parseAndValidate = jest.fn().mockRejectedValue(boom);
    const c = controllerWith({ checkService: { parseAndValidate } });

    await expect(
      c.parse(admin, {
        body: Buffer.from('x'),
        headers: { 'content-type': 'text/csv' },
      } as never),
    ).rejects.toBe(boom);
  });

  it('validate delegates the rows to the check service', async () => {
    const result = { results: [], counts: { total: 0 } };
    const validateRows = jest.fn().mockResolvedValue(result);
    const rows = [{ rowNumber: 2 }] as never;

    await expect(
      controllerWith({ checkService: { validateRows } }).validate(admin, {
        rows,
      } as never),
    ).resolves.toBe(result);
    expect(validateRows).toHaveBeenCalledWith(admin, rows);
  });

  it('errorRows returns the error-rows workbook as an attachment', async () => {
    const file = Buffer.from('xlsx');
    const errorRowsFile = jest.fn().mockResolvedValue(file);
    const reply = replyStub();
    const rows = [{ rowNumber: 2 }] as never;

    await controllerWith({ errorsService: { errorRowsFile } }).errorRows(
      admin,
      { rows } as never,
      reply as never,
    );

    expect(errorRowsFile).toHaveBeenCalledWith(admin, rows);
    expect(reply.type).toHaveBeenCalledWith(EMPLOYEE_TEMPLATE_MIME);
    expect(reply.header).toHaveBeenCalledWith(
      'content-disposition',
      `attachment; filename="${ERROR_ROWS_FILENAME}"`,
    );
    expect(reply.send).toHaveBeenCalledWith(file);
  });

  it('history turns an absent cursor into null and passes the limit through', async () => {
    const list = jest.fn().mockResolvedValue({ items: [], nextCursor: null });
    const c = controllerWith({ historyService: { list } });

    await c.history(admin, undefined, '10');
    expect(list).toHaveBeenLastCalledWith(admin, null, '10');
    await c.history(admin, 'cursor-1', undefined);
    expect(list).toHaveBeenLastCalledWith(admin, 'cursor-1', undefined);
  });

  it('failedRows returns the batch failed-rows workbook as an attachment', async () => {
    const file = Buffer.from('xlsx');
    const failedRowsFile = jest.fn().mockResolvedValue(file);
    const reply = replyStub();

    await controllerWith({ historyService: { failedRowsFile } }).failedRows(
      admin,
      'batch-1',
      reply as never,
    );

    expect(failedRowsFile).toHaveBeenCalledWith(admin, 'batch-1');
    expect(reply.type).toHaveBeenCalledWith(FAILED_ROWS_MIME);
    expect(reply.header).toHaveBeenCalledWith(
      'content-disposition',
      `attachment; filename="${FAILED_ROWS_FILENAME}"`,
    );
    expect(reply.send).toHaveBeenCalledWith(file);
  });

  it('undo delegates the batch id and returns the service result', async () => {
    const undo = jest
      .fn()
      .mockResolvedValue({ batchId: 'batch-1', removed: 2 });

    await expect(
      controllerWith({ undoService: { undo } }).undo(admin, 'batch-1'),
    ).resolves.toEqual({ batchId: 'batch-1', removed: 2 });
    expect(undo).toHaveBeenCalledWith(admin, 'batch-1');
  });

  it('status delegates the batch id and returns the service result', async () => {
    const status = jest.fn().mockResolvedValue({ batchId: 'batch-1' });

    await expect(
      controllerWith({ commitService: { status } }).status(admin, 'batch-1'),
    ).resolves.toEqual({ batchId: 'batch-1' });
    expect(status).toHaveBeenCalledWith(admin, 'batch-1');
  });
});
