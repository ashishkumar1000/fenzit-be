import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StorageEventDto } from './storage-event.dto';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const JOB_ID = '00000000-0000-4000-8000-000000000002';
const PG_INT_MAX = 2147483647;

const valid = {
  key: `${TENANT_ID}/jobs/${JOB_ID}/photos/upload-uuid.jpg`,
  size: 12345,
  tenantId: TENANT_ID,
  jobId: JOB_ID,
  attachmentType: 'photo',
};

async function errorsFor(plain: Record<string, unknown>) {
  const instance = plainToInstance(StorageEventDto, plain);
  return { instance, errors: await validate(instance) };
}

function props(errors: Array<{ property: string }>): string[] {
  return errors.map((e) => e.property);
}

describe('StorageEventDto validation', () => {
  it('accepts photo and signature events', async () => {
    expect((await errorsFor(valid)).errors).toHaveLength(0);
    expect(
      (await errorsFor({ ...valid, attachmentType: 'signature' })).errors,
    ).toHaveLength(0);
  });

  it('accepts non-v4 loose UUIDs for tenantId and jobId', async () => {
    const { errors } = await errorsFor({
      ...valid,
      tenantId: '00000000-0000-0000-0000-000000000001',
      jobId: '00000000-0000-0000-0000-000000000002',
    });
    expect(errors).toHaveLength(0);
  });

  it('requires a non-empty string key', async () => {
    for (const key of [undefined, null, '', 42]) {
      expect(props((await errorsFor({ ...valid, key })).errors)).toContain(
        'key',
      );
    }
  });

  it('bounds size to the Postgres INT range starting at 1 byte', async () => {
    for (const size of [1, PG_INT_MAX]) {
      expect((await errorsFor({ ...valid, size })).errors).toHaveLength(0);
    }
    for (const size of [0, -1, PG_INT_MAX + 1, 1.5, '123']) {
      expect(props((await errorsFor({ ...valid, size })).errors)).toContain(
        'size',
      );
    }
  });

  it('rejects malformed tenantId and jobId', async () => {
    const bad = await errorsFor({
      ...valid,
      tenantId: 'tenant-uuid',
      jobId: 'job-uuid',
    });
    expect(props(bad.errors)).toEqual(
      expect.arrayContaining(['tenantId', 'jobId']),
    );
  });

  it('accepts only photo or signature attachment types', async () => {
    for (const attachmentType of ['video', 'PHOTO', '']) {
      expect(
        props((await errorsFor({ ...valid, attachmentType })).errors),
      ).toContain('attachmentType');
    }
  });

  it('reports every missing required field', async () => {
    const { errors } = await errorsFor({});
    expect(props(errors).sort()).toEqual([
      'attachmentType',
      'jobId',
      'key',
      'size',
      'tenantId',
    ]);
  });
});
