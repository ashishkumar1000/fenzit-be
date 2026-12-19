import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ContactRequestsController } from './contact-requests.controller';
import { ContactRequestsService } from './contact-requests.service';
import { CAN_KEY } from '../common/decorators/can.decorator';

describe('ContactRequestsController', () => {
  it('wraps the service message in the response contract', async () => {
    const message = 'Thanks. We will call you back on the number you gave.';
    const submit = jest.fn().mockResolvedValue(message);
    const controller = new ContactRequestsController({
      submit,
    } as unknown as ContactRequestsService);
    const dto = { kind: 'call_back' as const, phone: '+919876543210' };

    await expect(controller.submit(dto as never)).resolves.toEqual({ message });
    expect(submit).toHaveBeenCalledWith(dto);
  });

  it('answers 202 Accepted and is public (no permission gate)', () => {
    const handler = ContactRequestsController.prototype.submit;
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(
      HttpStatus.ACCEPTED,
    );
    expect(Reflect.getMetadata('isPublic', handler)).toBe(true);
    expect(Reflect.getMetadata(CAN_KEY, handler)).toBeUndefined();
  });
});
