import { XLSX_MIME, acceptXlsxBody } from './xlsx-body-parser';

type Parser = (
  req: unknown,
  body: Buffer,
  done: (err: Error | null, body?: unknown) => void,
) => void;

interface Registration {
  contentType: RegExp;
  options: { parseAs: 'buffer'; bodyLimit?: number };
  parser: Parser;
}

function harness(): Registration[] {
  const registrations: Registration[] = [];
  acceptXlsxBody({
    addContentTypeParser: jest.fn(
      (
        contentType: RegExp,
        options: { parseAs: 'buffer'; bodyLimit?: number },
        parser: Parser,
      ) => {
        registrations.push({ contentType, options, parser });
      },
    ),
  });
  return registrations;
}

describe('acceptXlsxBody', () => {
  it('registers raw buffer parsers for xlsx and csv with a 10 MiB cap', () => {
    const registrations = harness();
    expect(registrations).toHaveLength(2);
    for (const reg of registrations) {
      expect(reg.options).toEqual({
        parseAs: 'buffer',
        bodyLimit: 10 * 1024 * 1024,
      });
    }
  });

  it('matches the xlsx MIME with or without a charset parameter only', () => {
    const [xlsx] = harness();
    expect(xlsx.contentType.test(XLSX_MIME)).toBe(true);
    expect(xlsx.contentType.test(`${XLSX_MIME}; charset=utf-8`)).toBe(true);
    expect(xlsx.contentType.test(`x${XLSX_MIME}`)).toBe(false);
    expect(xlsx.contentType.test(`${XLSX_MIME}x`)).toBe(false);
  });

  it('matches text/csv with or without parameters only', () => {
    const [, csv] = harness();
    expect(csv.contentType.test('text/csv')).toBe(true);
    expect(csv.contentType.test('text/csv; charset=utf-8')).toBe(true);
    expect(csv.contentType.test('text/csvx')).toBe(false);
    expect(csv.contentType.test('application/json')).toBe(false);
  });

  it('hands the exact buffer to the route, preserving CSV leading zeros', () => {
    const registrations = harness();
    for (const reg of registrations) {
      const body = Buffer.from('00123,Asha\n');
      const done = jest.fn();
      reg.parser({}, body, done);
      expect(done).toHaveBeenCalledWith(null, body);
      expect(done.mock.calls[0][1]).toBe(body);
    }
  });
});
