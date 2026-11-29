import {
  PLATFORM_WIDE_PERMISSIONS,
  permissionsFor,
} from './permissions';
import { Role } from '../enums/role.enum';

/**
 * Pins the Play Console grants (epic 28). Both sit behind the platform-only
 * dashboard, so only the platform admin may hold them. A dropped or widened
 * grant would open or close the whole Play surface without any service test
 * failing, so each rule is pinned here.
 */
const PLAY_PERMISSIONS = ['play_console.read', 'play_console.manage'] as const;
const NON_PLATFORM_ROLES = Object.values(Role).filter(
  (r) => r !== Role.PLATFORM_ADMIN,
);

describe('play console grants (epic 28)', () => {
  it.each(PLAY_PERMISSIONS)(
    'the platform admin holds %s',
    (permission) => {
      expect(permissionsFor(Role.PLATFORM_ADMIN).has(permission)).toBe(true);
    },
  );

  it.each(PLAY_PERMISSIONS)(
    'no company role holds %s, not even a company admin',
    (permission) => {
      for (const role of NON_PLATFORM_ROLES) {
        expect({ role, has: permissionsFor(role).has(permission) }).toEqual({
          role,
          has: false,
        });
      }
    },
  );

  it.each(PLAY_PERMISSIONS)(
    'a signed-in person with no company membership does not hold %s',
    (permission) => {
      expect(permissionsFor(null).has(permission)).toBe(false);
    },
  );

  it.each(PLAY_PERMISSIONS)(
    '%s is platform-wide, so a platform admin without a company can use it',
    (permission) => {
      expect(PLATFORM_WIDE_PERMISSIONS.has(permission)).toBe(true);
    },
  );
});
