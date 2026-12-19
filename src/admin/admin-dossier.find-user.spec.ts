import type { PoolClient } from 'pg';
import { findUserByPhone } from './admin-dossier';

function txWith(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue({ rows });
  return { tx: { query } as unknown as PoolClient, query };
}

describe('findUserByPhone', () => {
  it('maps a matching row and its booleans', async () => {
    const { tx, query } = txWith([
      {
        id: 'user-1',
        name: null,
        country_code: '+91',
        phone_number: '9876543210',
        email: null,
        platform_admin: 1,
        disabled: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    await expect(
      findUserByPhone(tx, { countryCode: '+91', phoneNumber: '9876543210' }),
    ).resolves.toEqual({
      id: 'user-1',
      name: null,
      countryCode: '+91',
      phoneNumber: '9876543210',
      email: null,
      platformAdmin: true,
      disabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('users'), [
      '+91',
      '9876543210',
    ]);
  });

  it('returns null when no user matches', async () => {
    const { tx } = txWith([]);

    await expect(
      findUserByPhone(tx, { countryCode: '+91', phoneNumber: '0000000000' }),
    ).resolves.toBeNull();
  });

  it('maps a real pg Date created_at to an ISO string, never null', async () => {
    const { tx } = txWith([
      {
        id: 'user-1',
        name: 'Asha Rai',
        country_code: '+91',
        phone_number: '9876543210',
        email: null,
        platform_admin: false,
        disabled: false,
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);

    const found = await findUserByPhone(tx, {
      countryCode: '+91',
      phoneNumber: '9876543210',
    });

    expect(found?.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });
});
