import 'reflect-metadata';
import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  PATH_METADATA,
  METHOD_METADATA,
  HTTP_CODE_METADATA,
} from '@nestjs/common/constants';
import { PlacesController } from './places.controller';
import { PlacesService } from './places.service';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';

// The guard reads the handler's own decorator metadata; the reference is never
// called, so its `this` binding is irrelevant.
// eslint-disable-next-line @typescript-eslint/unbound-method -- metadata only
const handler = PlacesController.prototype.geocode;

/**
 * Runs the REAL PermissionsGuard with the REAL Reflector against the
 * geocode handler's own decorator metadata, so these tests fail if someone
 * changes or removes the @Can('places.search') on the route.
 */
function guardDecision(user: RequestUser | undefined): 'allow' | 'deny' {
  const guard = new PermissionsGuard(new Reflector());
  const ctx = {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => handler,
    getClass: () => PlacesController,
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(ctx) ? 'allow' : 'deny';
  } catch {
    return 'deny';
  }
}

function guardRefusal(user: RequestUser): unknown {
  const guard = new PermissionsGuard(new Reflector());
  const ctx = {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => handler,
    getClass: () => PlacesController,
  } as unknown as ExecutionContext;
  try {
    guard.canActivate(ctx);
  } catch (error) {
    return error;
  }
  throw new Error('expected the guard to refuse');
}

const userWith = (
  role: Role | null,
  tenantId: string | null = '22222222-2222-4222-8222-222222222222',
): RequestUser => ({
  userId: '11111111-1111-4111-8111-111111111111',
  tenantId: role === null ? null : tenantId,
  role,
  platformAdmin: role === Role.PLATFORM_ADMIN,
  rawJwt: 'jwt',
});

describe('PlacesController GET /places/geocode (QA)', () => {
  describe('route metadata', () => {
    it('should be served as GET on the path geocode', () => {
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('geocode');
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
        RequestMethod.GET,
      );
    });

    it('should return 200 on success', () => {
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
    });

    it('should require exactly places.search — the same grant as the other places routes', () => {
      expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual(['places.search']);
    });

    it('should not be marked public or any-member, so the guard cannot be bypassed by a stray decorator', () => {
      const reflector = new Reflector();
      expect(reflector.get('isPublic', handler)).toBeUndefined();
      expect(reflector.get('anyMember', handler)).toBeUndefined();
    });
  });

  describe('who may call it (real guard decision)', () => {
    it('should allow a PLATFORM_ADMIN (staff) user', () => {
      expect(guardDecision(userWith(Role.PLATFORM_ADMIN))).toBe('allow');
    });

    it('should allow a COMPANY_ADMIN (owner) for their own company', () => {
      expect(guardDecision(userWith(Role.COMPANY_ADMIN))).toBe('allow');
    });

    it('should refuse an EMPLOYEE', () => {
      expect(guardDecision(userWith(Role.EMPLOYEE))).toBe('deny');
    });

    it('should refuse a VIEWER', () => {
      expect(guardDecision(userWith(Role.VIEWER))).toBe('deny');
    });

    it('should refuse a signed-in person with no company membership (null role)', () => {
      expect(guardDecision(userWith(null))).toBe('deny');
    });

    it('should refuse a request with no authenticated user at all', () => {
      expect(guardDecision(undefined)).toBe('deny');
    });

    it('should refuse a staff member who names no company, with the header message', () => {
      // places.search is company-scoped: without a company the guard refuses
      // and says which header names one (403, never a 400 from the service).
      expect(guardDecision(userWith(Role.PLATFORM_ADMIN, null))).toBe('deny');
      expect(guardRefusal(userWith(Role.PLATFORM_ADMIN, null))).toMatchObject({
        status: 403,
        response: {
          error_code: 'FORBIDDEN',
          message: 'Name the company with the X-Company-Id header',
        },
      });
    });
  });

  describe('delegation', () => {
    it('should pass the caller and the already-validated address parts to the service', async () => {
      const geocodeAddress = jest.fn().mockResolvedValue({
        formattedAddress: null,
        latitude: null,
        longitude: null,
      });
      const controller = new PlacesController({
        geocodeAddress,
      } as unknown as PlacesService);
      const staff = userWith(Role.PLATFORM_ADMIN);

      await controller.geocode(staff, { address: 'MG Road, Bengaluru' });

      expect(geocodeAddress).toHaveBeenCalledWith(staff, {
        address: 'MG Road, Bengaluru',
        city: undefined,
        state: undefined,
        pincode: undefined,
      });
    });
  });
});

describe('PlacesController — autosuggest/resolve/reverse delegation', () => {
  const user = userWith(Role.COMPANY_ADMIN);

  it('autosuggest passes the caller, q and sessionToken', async () => {
    const autosuggest = jest.fn().mockResolvedValue({ suggestions: [] });
    const controller = new PlacesController({
      autosuggest,
    } as unknown as PlacesService);
    await controller.autosuggest(user, {
      q: 'MG Road',
      sessionToken: 'session-1',
    } as never);
    expect(autosuggest).toHaveBeenCalledWith(user, 'MG Road', 'session-1');
  });

  it('resolve passes the caller, placeId and sessionToken', async () => {
    const resolve = jest.fn().mockResolvedValue({ placeId: 'p1' });
    const controller = new PlacesController({
      resolve,
    } as unknown as PlacesService);
    await controller.resolve(
      user,
      { placeId: 'p1' } as never,
      { sessionToken: 'session-1' } as never,
    );
    expect(resolve).toHaveBeenCalledWith(user, 'p1', 'session-1');
  });

  it('reverse passes the caller and the parsed coordinates', async () => {
    const reverse = jest.fn().mockResolvedValue({ formattedAddress: null });
    const controller = new PlacesController({
      reverse,
    } as unknown as PlacesService);
    await controller.reverse(user, { lat: 19.13, lng: 72.82 } as never);
    expect(reverse).toHaveBeenCalledWith(user, 19.13, 72.82);
  });
});
