import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { CurrentUser } from './current-user.decorator';

const ROUTE_ARGS_METADATA = '__routeArguments__';
const CUSTOM_ROUTE_ARGS_METADATA = '__customRouteArgs__';

interface CustomArgEntry {
  index: number;
  factory: (data: unknown, ctx: ExecutionContext) => unknown;
  data: unknown;
  pipes: unknown[];
}

class ProbeController {
  handler(@CurrentUser() user: unknown): unknown {
    return user;
  }
}

function customUserArg(): CustomArgEntry {
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    ProbeController,
    'handler',
  ) as Record<string, CustomArgEntry> | undefined;
  const entry = Object.entries(args ?? {}).find(([key]) =>
    key.endsWith(`${CUSTOM_ROUTE_ARGS_METADATA}:0`),
  )?.[1];
  if (!entry) throw new Error('CurrentUser route arg metadata missing');
  return entry;
}

function ctxWithRequest(request: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('CurrentUser param decorator', () => {
  it('registers a CUSTOM route argument at parameter index 0', () => {
    const entry = customUserArg();
    expect(entry.index).toBe(0);
    expect(typeof entry.factory).toBe('function');
  });

  it('returns request.user for the handler context', () => {
    const user = {
      userId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      role: 'company_admin',
    };

    const resolved = customUserArg().factory(
      undefined,
      ctxWithRequest({ user }),
    );

    expect(resolved).toBe(user);
    expect(resolved).toMatchObject({ userId: user.userId });
  });

  it('returns undefined when the request carries no authenticated user', () => {
    expect(
      customUserArg().factory(undefined, ctxWithRequest({})),
    ).toBeUndefined();
  });
});
