import { HttpStatus, RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ALLOW_EXPIRED_SUBSCRIPTION_KEY } from '../common/decorators/allow-expired-subscription.decorator';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { DeviceTokensController } from './device-tokens.controller';
import type { DeviceTokensService } from './device-tokens.service';
import type { RegisterDeviceTokenDto } from './dto/register-device-token.dto';
import type { DeviceTokenParamDto } from './dto/device-token-param.dto';

const USER = {
  userId: '0f5e6d7c-8a9b-4c0d-8e1f-2a3b4c5d6e7f',
  tenantId: 'f9d5ca79-a245-4a0d-9393-e4a2af718885',
  role: 'technician',
  platformAdmin: false,
  rawJwt: 'jwt',
} as unknown as RequestUser;

describe('DeviceTokensController', () => {
  let service: {
    register: jest.Mock;
    unregister: jest.Mock;
  };
  let controller: DeviceTokensController;

  beforeEach(() => {
    service = {
      register: jest.fn().mockResolvedValue(undefined),
      unregister: jest.fn().mockResolvedValue(undefined),
    };
    controller = new DeviceTokensController(
      service as unknown as DeviceTokensService,
    );
  });

  it('register delegates to the service with the JWT user and body DTO', async () => {
    const dto = {
      token: 'fcm-token',
      platform: 'android',
    } as RegisterDeviceTokenDto;

    await controller.register(USER, dto);

    expect(service.register).toHaveBeenCalledWith(USER, dto);
  });

  it('unregister delegates with the JWT user and path token', async () => {
    const params = { token: 'fcm-token' } as DeviceTokenParamDto;

    await controller.unregister(USER, params);

    expect(service.unregister).toHaveBeenCalledWith(USER, 'fcm-token');
  });

  it('both routes declare 204 No Content responses', () => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, controller.register)).toBe(
      HttpStatus.NO_CONTENT,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, controller.unregister)).toBe(
      HttpStatus.NO_CONTENT,
    );
  });

  it('the controller is open to any member and only unregister is expiry-exempt', () => {
    expect(Reflect.getMetadata(ANY_MEMBER_KEY, DeviceTokensController)).toBe(
      true,
    );
    expect(
      Reflect.getMetadata(
        ALLOW_EXPIRED_SUBSCRIPTION_KEY,
        controller.unregister,
      ),
    ).toBe(true);
    expect(
      Reflect.getMetadata(ALLOW_EXPIRED_SUBSCRIPTION_KEY, controller.register),
    ).toBeUndefined();
  });

  it('uses the device-tokens route prefix and DELETE :token for unregister', () => {
    expect(Reflect.getMetadata('path', DeviceTokensController)).toBe(
      'device-tokens',
    );
    expect(Reflect.getMetadata('path', controller.unregister)).toBe(':token');
    expect(Reflect.getMetadata('method', controller.unregister)).toBe(
      RequestMethod.DELETE,
    );
  });
});
