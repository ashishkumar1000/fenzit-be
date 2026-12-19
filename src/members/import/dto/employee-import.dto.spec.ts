import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import {
  IMPORT_COLUMNS,
  MAX_CELL_CHARS,
  MAX_ROWS,
} from '../employee-import.columns';
import { CommitImportDto } from './commit-import.dto';
import { ErrorRowsDto } from './error-rows.dto';
import { ImportRowDto, ValidateImportDto } from './validate-import.dto';

const validRow = (rowNumber = 2): ImportRowDto => ({
  rowNumber,
  fullName: 'Asha Rao',
  mobile: '9111111111',
});

async function check<T extends object>(cls: new () => T, plain: unknown) {
  const instance = plainToInstance(cls, plain);
  return { instance, errors: await validate(instance as object) };
}

function errorProperties(errors: ValidationError[]): string[] {
  const out: string[] = [];
  const walk = (list: ValidationError[]) => {
    for (const e of list) {
      out.push(e.property);
      walk(e.children ?? []);
    }
  };
  walk(errors);
  return out;
}

function constraintsFor(errors: ValidationError[], property: string): string[] {
  const out: string[] = [];
  const walk = (list: ValidationError[]) => {
    for (const e of list) {
      if (e.property === property) {
        out.push(...Object.values(e.constraints ?? {}));
      }
      walk(e.children ?? []);
    }
  };
  walk(errors);
  return out;
}

describe('employee import DTOs', () => {
  describe('ImportRowDto', () => {
    it('accepts a minimal row and does not require optional cells', async () => {
      const { errors, instance } = await check(ImportRowDto, validRow());
      expect(errors).toHaveLength(0);
      expect(instance.fullName).toBe('Asha Rao');
    });

    it('rejects a rowNumber that is missing, below 2, above the cap or not an integer', async () => {
      for (const rowNumber of [undefined, 1, 0, -5, 1_000_001, 2.5, '2']) {
        const { errors } = await check(ImportRowDto, {
          fullName: 'Asha',
          ...(rowNumber === undefined ? {} : { rowNumber }),
        });
        expect(errorProperties(errors)).toContain('rowNumber');
      }
      expect((await check(ImportRowDto, { rowNumber: 2 })).errors).toHaveLength(
        0,
      );
      expect(
        (await check(ImportRowDto, { rowNumber: 1_000_000 })).errors,
      ).toHaveLength(0);
      expect(
        (await check(ImportRowDto, { rowNumber: 1_000_001 })).errors,
      ).not.toHaveLength(0);
    });

    it('accepts numericColumns up to the catalogue size and rejects bad shapes', async () => {
      const keys = IMPORT_COLUMNS.map((c) => c.key);
      expect(
        (
          await check(ImportRowDto, {
            rowNumber: 2,
            numericColumns: keys,
          })
        ).errors,
      ).toHaveLength(0);

      const tooMany = [...keys, keys[0]];
      expect(
        errorProperties(
          (await check(ImportRowDto, { rowNumber: 2, numericColumns: tooMany }))
            .errors,
        ),
      ).toContain('numericColumns');
      expect(
        errorProperties(
          (await check(ImportRowDto, { rowNumber: 2, numericColumns: [42] }))
            .errors,
        ),
      ).toContain('numericColumns');
      expect(
        errorProperties(
          (await check(ImportRowDto, { rowNumber: 2, numericColumns: 'pan' }))
            .errors,
        ),
      ).toContain('numericColumns');
    });

    it('caps every catalogue text cell at 1000 characters and rejects non-strings', async () => {
      for (const column of IMPORT_COLUMNS) {
        const ok = await check(ImportRowDto, {
          rowNumber: 2,
          [column.key]: 'x'.repeat(MAX_CELL_CHARS),
        });
        expect(ok.errors).toHaveLength(0);

        const tooLong = await check(ImportRowDto, {
          rowNumber: 2,
          [column.key]: 'x'.repeat(MAX_CELL_CHARS + 1),
        });
        expect(errorProperties(tooLong.errors)).toContain(column.key);

        const wrongType = await check(ImportRowDto, {
          rowNumber: 2,
          [column.key]: 123,
        });
        expect(errorProperties(wrongType.errors)).toContain(column.key);
      }
    });
  });

  describe('ValidateImportDto and ErrorRowsDto', () => {
    it.each([
      ['ValidateImportDto', ValidateImportDto],
      ['ErrorRowsDto', ErrorRowsDto],
    ])('%s accepts one valid row', async (_name, cls) => {
      const { errors } = await check(cls, { rows: [validRow()] });
      expect(errors).toHaveLength(0);
    });

    it.each([
      ['ValidateImportDto', ValidateImportDto],
      ['ErrorRowsDto', ErrorRowsDto],
    ])(
      '%s rejects a missing, empty or non-array rows list',
      async (_name, cls) => {
        for (const payload of [
          {},
          { rows: [] },
          { rows: 'nope' },
          { rows: null },
        ]) {
          const { errors } = await check(cls, payload);
          expect(errorProperties(errors)).toContain('rows');
        }
      },
    );

    it.each([
      ['ValidateImportDto', ValidateImportDto],
      ['ErrorRowsDto', ErrorRowsDto],
    ])('%s rejects more than 500 rows and accepts 500', async (_name, cls) => {
      const rows = Array.from({ length: MAX_ROWS }, (_, i) => validRow(i + 2));
      expect((await check(cls, { rows })).errors).toHaveLength(0);
      const over = await check(cls, {
        rows: [...rows, validRow(MAX_ROWS + 2)],
      });
      expect(errorProperties(over.errors)).toContain('rows');
    });

    it.each([
      ['ValidateImportDto', ValidateImportDto],
      ['ErrorRowsDto', ErrorRowsDto],
    ])(
      '%s rejects duplicate row numbers with a clear message',
      async (_name, cls) => {
        const { errors } = await check(cls, {
          rows: [validRow(2), validRow(2)],
        });
        expect(constraintsFor(errors, 'rows')).toContain(
          'Each row must have its own rowNumber.',
        );
      },
    );

    it.each([
      ['ValidateImportDto', ValidateImportDto],
      ['ErrorRowsDto', ErrorRowsDto],
    ])('%s validates the nested row shape', async (_name, cls) => {
      const { errors } = await check(cls, {
        rows: [{ rowNumber: 1 }],
      });
      expect(errorProperties(errors)).toContain('rowNumber');
    });
  });

  describe('CommitImportDto', () => {
    const valid = {
      fileName: 'employees.xlsx',
      inviteMode: 'now',
      rows: [validRow()],
    };

    it('accepts a valid commit for both invite modes', async () => {
      for (const inviteMode of ['now', 'later']) {
        const { errors } = await check(CommitImportDto, {
          ...valid,
          inviteMode,
        });
        expect(errors).toHaveLength(0);
      }
    });

    it('requires a 1-255 character file name', async () => {
      for (const fileName of [undefined, '', 'x'.repeat(256), 42]) {
        const { errors } = await check(CommitImportDto, {
          ...valid,
          fileName,
        });
        expect(errorProperties(errors)).toContain('fileName');
      }
      expect(
        (
          await check(CommitImportDto, {
            ...valid,
            fileName: 'x'.repeat(255),
          })
        ).errors,
      ).toHaveLength(0);
    });

    it('accepts only now or later as the invite mode', async () => {
      for (const inviteMode of [undefined, 'sms', '', 'NOW']) {
        const { errors } = await check(CommitImportDto, {
          ...valid,
          inviteMode,
        });
        expect(errorProperties(errors)).toContain('inviteMode');
      }
    });

    it('rejects an empty, oversized or duplicate row list and nested bad rows', async () => {
      for (const rows of [[], undefined, 'nope']) {
        const { errors } = await check(CommitImportDto, {
          ...valid,
          rows,
        });
        expect(errorProperties(errors)).toContain('rows');
      }
      const over = Array.from({ length: MAX_ROWS + 1 }, (_, i) =>
        validRow(i + 2),
      );
      expect(
        errorProperties(
          (await check(CommitImportDto, { ...valid, rows: over })).errors,
        ),
      ).toContain('rows');

      const duplicates = await check(CommitImportDto, {
        ...valid,
        rows: [validRow(2), validRow(2)],
      });
      expect(constraintsFor(duplicates.errors, 'rows')).toContain(
        'Each row must have its own rowNumber.',
      );

      const nested = await check(CommitImportDto, {
        ...valid,
        rows: [{ rowNumber: 1 }],
      });
      expect(errorProperties(nested.errors)).toContain('rowNumber');
    });
  });
});
