import 'reflect-metadata';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { StorageEventDto } from './dto/storage-event.dto';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const dto: StorageEventDto = {
  key: '00000000-0000-0000-0000-000000000001/jobs/00000000-0000-0000-0000-000000000002/photos/upload-uuid.jpg',
  size: 12345,
  tenantId: '00000000-0000-0000-0000-000000000001',
  jobId: '00000000-0000-0000-0000-000000000002',
  attachmentType: 'photo',
};

describe('WebhooksController', () => {
  it('handleStorageEvent delegates the authorization header and body', async () => {
    const handleStorageEvent = jest.fn().mockResolvedValue(undefined);
    const controller = new WebhooksController({
      handleStorageEvent,
    } as unknown as WebhooksService);

    await expect(
      controller.handleStorageEvent('Bearer worker-secret', dto),
    ).resolves.toBeUndefined();
    expect(handleStorageEvent).toHaveBeenCalledWith(
      'Bearer worker-secret',
      dto,
    );
  });

  it('passes a missing authorization header as undefined', async () => {
    const handleStorageEvent = jest.fn().mockResolvedValue(undefined);
    const controller = new WebhooksController({
      handleStorageEvent,
    } as unknown as WebhooksService);

    await controller.handleStorageEvent(undefined, dto);

    expect(handleStorageEvent).toHaveBeenCalledWith(undefined, dto);
  });

  it('propagates an unauthorized rejection unchanged', async () => {
    const handleStorageEvent = jest
      .fn()
      .mockRejectedValue(new Error('Unauthorized'));
    const controller = new WebhooksController({
      handleStorageEvent,
    } as unknown as WebhooksService);

    await expect(
      controller.handleStorageEvent('Bearer wrong', dto),
    ).rejects.toThrow('Unauthorized');
  });

  it('is wired as a public POST internal/webhooks/storage with HttpCode 200', () => {
    const target = WebhooksController.prototype.handleStorageEvent as object;
    expect(Reflect.getMetadata(PATH_METADATA, WebhooksController)).toBe(
      'internal/webhooks',
    );
    expect(Reflect.getMetadata(PATH_METADATA, target)).toBe('storage');
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(1);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, target)).toBe(true);
  });
});
