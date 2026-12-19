import type { ConfigService } from '@nestjs/config';

const mockCreateClient = jest.fn((...args: unknown[]) => ({ args }));

jest.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => mockCreateClient(...args),
}));

import { SupabaseClientFactory } from './supabase-client.factory';

function config(values: Partial<Record<string, string>>): ConfigService {
  return {
    getOrThrow: jest.fn((key: string) => {
      const found = values[key];
      if (found === undefined) throw new Error(`missing ${key}`);
      return found;
    }),
  } as unknown as ConfigService;
}

const VALUES = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('SupabaseClientFactory', () => {
  it('requires the URL, anon key and service-role key at construction', () => {
    expect(() => new SupabaseClientFactory(config(VALUES))).not.toThrow();
    expect(
      () =>
        new SupabaseClientFactory(
          config({ SUPABASE_URL: VALUES.SUPABASE_URL }),
        ),
    ).toThrow('missing SUPABASE_ANON_KEY');
    expect(
      () =>
        new SupabaseClientFactory(
          config({
            SUPABASE_URL: VALUES.SUPABASE_URL,
            SUPABASE_ANON_KEY: VALUES.SUPABASE_ANON_KEY,
          }),
        ),
    ).toThrow('missing SUPABASE_SERVICE_ROLE_KEY');
  });

  it('scopes a per-request client to the caller JWT (never sharing auth state)', () => {
    const factory = new SupabaseClientFactory(config(VALUES));

    factory.create('jwt-a');
    factory.create('jwt-b');

    expect(mockCreateClient).toHaveBeenNthCalledWith(
      1,
      VALUES.SUPABASE_URL,
      VALUES.SUPABASE_ANON_KEY,
      {
        global: { headers: { Authorization: 'Bearer jwt-a' } },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
    expect(mockCreateClient).toHaveBeenNthCalledWith(
      2,
      VALUES.SUPABASE_URL,
      VALUES.SUPABASE_ANON_KEY,
      expect.objectContaining({
        global: { headers: { Authorization: 'Bearer jwt-b' } },
      }),
    );
  });

  it('creates an anon-key public client with no user Authorization header', () => {
    const factory = new SupabaseClientFactory(config(VALUES));

    factory.createPublic();

    expect(mockCreateClient).toHaveBeenCalledWith(
      VALUES.SUPABASE_URL,
      VALUES.SUPABASE_ANON_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
  });

  it('creates an admin client with the service-role key and no user token', () => {
    const factory = new SupabaseClientFactory(config(VALUES));

    factory.createAdmin();

    expect(mockCreateClient).toHaveBeenCalledWith(
      VALUES.SUPABASE_URL,
      VALUES.SUPABASE_SERVICE_ROLE_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
  });
});
