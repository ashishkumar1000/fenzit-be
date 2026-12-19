import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { StorageService } from './storage.service';

const mockSend = jest.fn();

// Mock AWS SDK modules before importing the service
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({
    // verifyObjectExists HeadObjects the key before presigning — resolve by default.
    send: (...args: unknown[]) => mockSend(...args),
  })),
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input) => ({ input, type: 'put' })),
  GetObjectCommand: jest
    .fn()
    .mockImplementation((input) => ({ input, type: 'get' })),
  HeadObjectCommand: jest
    .fn()
    .mockImplementation((input) => ({ input, type: 'head' })),
  DeleteObjectCommand: jest
    .fn()
    .mockImplementation((input) => ({ input, type: 'delete' })),
}));

const mockGetSignedUrl = jest
  .fn()
  .mockResolvedValue('https://r2.example.com/signed');
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

describe('StorageService', () => {
  let service: StorageService;

  const mockConfig = {
    getOrThrow: jest.fn((key: string) => {
      const vals: Record<string, string> = {
        CLOUDFLARE_R2_BUCKET: 'test-bucket',
        CLOUDFLARE_R2_ACCOUNT_ID: 'account-123',
        CLOUDFLARE_R2_ACCESS_KEY: 'key',
        CLOUDFLARE_R2_SECRET_KEY: 'secret',
      };
      return (
        vals[key] ??
        (() => {
          throw new Error(`missing ${key}`);
        })()
      );
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StorageService,
        { provide: ConfigService, useValue: mockConfig },
      ],
    }).compile();

    service = module.get<StorageService>(StorageService);
    mockGetSignedUrl.mockClear();
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('getPresignedUploadUrl calls getSignedUrl with PutObjectCommand and correct expiresIn', async () => {
    const url = await service.getPresignedUploadUrl(
      'tenant/jobs/job1/photos/uuid.jpg',
      'image/jpeg',
      900,
    );

    expect(url).toBe('https://r2.example.com/signed');
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
    const [, cmd, opts] = mockGetSignedUrl.mock.calls[0] as [
      unknown,
      { type: string },
      { expiresIn: number; signableHeaders: Set<string> },
    ];
    expect(cmd.type).toBe('put');
    expect(opts.expiresIn).toBe(900);
    expect(opts.signableHeaders).toBeInstanceOf(Set);
    expect(opts.signableHeaders.has('content-type')).toBe(true);
  });

  it('getPresignedReadUrl calls getSignedUrl with GetObjectCommand and correct expiresIn', async () => {
    const url = await service.getPresignedReadUrl(
      'tenant/jobs/job1/photos/uuid.jpg',
      3600,
    );

    expect(url).toBe('https://r2.example.com/signed');
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
    const [, cmd, opts] = mockGetSignedUrl.mock.calls[0] as [
      unknown,
      { type: string },
      { expiresIn: number },
    ];
    expect(cmd.type).toBe('get');
    expect(opts.expiresIn).toBe(3600);
  });

  it('getObjectMeta returns size and content type, defaulting a missing size to 0', async () => {
    mockSend.mockResolvedValue({
      ContentLength: 2048,
      ContentType: 'image/png',
    });
    await expect(service.getObjectMeta('k')).resolves.toEqual({
      contentLength: 2048,
      contentType: 'image/png',
    });

    mockSend.mockResolvedValue({ ContentType: undefined });
    await expect(service.getObjectMeta('k')).resolves.toEqual({
      contentLength: 0,
      contentType: undefined,
    });
  });

  it('getObjectMeta maps a 404 to null and rethrows other failures', async () => {
    mockSend.mockRejectedValue({ $metadata: { httpStatusCode: 404 } });
    await expect(service.getObjectMeta('missing')).resolves.toBeNull();

    mockSend.mockRejectedValue({ $metadata: { httpStatusCode: 503 } });
    await expect(service.getObjectMeta('k')).rejects.toEqual({
      $metadata: { httpStatusCode: 503 },
    });
  });

  it('getObjectHead reads a ranged byte prefix (default 12 bytes)', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    mockSend.mockResolvedValue({
      Body: { transformToByteArray: jest.fn().mockResolvedValue(bytes) },
    });

    await expect(service.getObjectHead('k')).resolves.toBe(bytes);
    const [command] = mockSend.mock.calls[0] as [
      { input: { Range: string; Key: string } },
    ];
    expect(command.input.Range).toBe('bytes=0-11');
    expect(command.input.Key).toBe('k');
  });

  it('getObjectHead returns null when the body cannot be read and honours a custom length', async () => {
    mockSend.mockResolvedValue({ Body: undefined });
    await expect(service.getObjectHead('k', 4)).resolves.toBeNull();
    const [command] = mockSend.mock.calls[0] as [{ input: { Range: string } }];
    expect(command.input.Range).toBe('bytes=0-3');
  });

  it('getObjectHead maps a 404 to null and rethrows other failures', async () => {
    mockSend.mockRejectedValue({ $metadata: { httpStatusCode: 404 } });
    await expect(service.getObjectHead('missing')).resolves.toBeNull();

    mockSend.mockRejectedValue(new Error('network down'));
    await expect(service.getObjectHead('k')).rejects.toThrow('network down');
  });

  it('getPresignedReadUrl fails when the existence check fails, without signing', async () => {
    mockSend.mockRejectedValue({ $metadata: { httpStatusCode: 503 } });
    await expect(service.getPresignedReadUrl('k', 60)).rejects.toEqual({
      $metadata: { httpStatusCode: 503 },
    });
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('presignReadUrl signs locally without a HeadObject round-trip', async () => {
    const url = await service.presignReadUrl('k', 60);
    expect(url).toBe('https://r2.example.com/signed');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('deleteObject deletes the object and swallows failures with a warning', async () => {
    await service.deleteObject('k');
    expect(mockSend).toHaveBeenCalledTimes(1);
    const [command] = mockSend.mock.calls[0] as [
      { type: string; input: Record<string, unknown> },
    ];
    expect(command.type).toBe('delete');
    expect(command.input).toEqual({ Bucket: 'test-bucket', Key: 'k' });

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const failure = new Error('r2 down');
    mockSend.mockRejectedValue(failure);
    await expect(service.deleteObject('k')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Could not delete object: key=k',
      failure,
    );
  });

  it('putObject uploads the body with its content type', async () => {
    const body = Buffer.from('pdf-bytes');
    await service.putObject('reports/a.pdf', 'application/pdf', body);

    const [command] = mockSend.mock.calls[0] as [
      { input: Record<string, unknown> },
    ];
    expect(command.input).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'reports/a.pdf',
      ContentType: 'application/pdf',
      Body: body,
    });
  });
});
