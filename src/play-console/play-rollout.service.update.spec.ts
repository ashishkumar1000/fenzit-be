import { HttpException, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { PlayConsoleVersionService } from './play-console-version.service';
import { PlayRolloutService } from './play-rollout.service';
import type { PlaySyncService } from './sync/play-sync.service';
import type { RolloutDto } from './dto/rollout.dto';

const BASE = 'https://play.example/edits/edit-1';
const TRACK_URL = `${BASE}/tracks/production`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PlayRolloutService.update', () => {
  let fetchMock: jest.SpyInstance;
  let commit: jest.Mock;
  let edits: { withEdit: jest.Mock };
  let sync: { syncKind: jest.Mock };
  let forget: jest.Mock;
  let rpc: jest.Mock;
  let service: PlayRolloutService;
  let releases: Array<Record<string, unknown>>;
  let putBody: unknown;
  let getStatus: number;

  beforeEach(() => {
    releases = [
      {
        versionCodes: ['10410'],
        status: 'inProgress',
        userFraction: 0.2,
      },
    ];
    putBody = undefined;
    getStatus = 200;
    commit = jest.fn().mockResolvedValue(undefined);
    edits = {
      withEdit: jest.fn((fn: (edit: unknown) => Promise<unknown>) =>
        fn({
          url: BASE,
          headers: { authorization: 'Bearer tok' },
          commit,
        }),
      ),
    };
    sync = { syncKind: jest.fn().mockResolvedValue(null) };
    forget = jest.fn();
    rpc = jest.fn().mockResolvedValue({ error: null });
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url !== TRACK_URL)
          return Promise.reject(new Error(`unexpected URL ${url}`));
        if ((init?.method ?? 'GET') === 'GET') {
          if (getStatus !== 200) {
            return Promise.resolve(new Response('', { status: getStatus }));
          }
          return Promise.resolve(json({ releases }));
        }
        if (init?.method === 'PUT') {
          putBody = JSON.parse(String(init.body)) as unknown;
          return Promise.resolve(json({}));
        }
        return Promise.reject(new Error(`unexpected method ${init?.method}`));
      });
    service = new PlayRolloutService(
      edits as never,
      sync as unknown as PlaySyncService,
      {
        createAdmin: () => ({ rpc }),
      } as unknown as SupabaseClientFactory,
      { forget } as unknown as PlayConsoleVersionService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function dto(over: Partial<RolloutDto> = {}): RolloutDto {
    return {
      action: 'set_fraction',
      userFraction: 0.5,
      expectedVersionCode: 10410,
      ...over,
    };
  }

  it('applies a share change, commits the edit, audits it and invalidates caches', async () => {
    const result = await service.update('admin-1', dto());

    expect(result).toEqual({
      changed: true,
      status: 'inProgress',
      userFraction: 0.5,
    });
    expect(putBody).toEqual({
      track: 'production',
      releases: [
        { versionCodes: ['10410'], status: 'inProgress', userFraction: 0.5 },
      ],
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('write_audit_row', {
      p_actor: 'admin-1',
      p_action: 'play.rollout.update',
      p_tenant_id: null,
      p_target_user: null,
      p_details: {
        action: 'set_fraction',
        versionCode: 10410,
        fromFraction: 0.2,
        toFraction: 0.5,
      },
    });
    expect(forget).toHaveBeenCalledTimes(1);
    expect(sync.syncKind).toHaveBeenCalledWith('tracks');
  });

  it('is a no-op when the target rollout state already holds', async () => {
    releases = [{ versionCodes: ['10410'], status: 'completed' }];

    const result = await service.update('admin-1', dto({ action: 'complete' }));

    expect(result).toEqual({
      changed: false,
      status: 'completed',
      userFraction: null,
    });
    expect(putBody).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(sync.syncKind).not.toHaveBeenCalled();
  });

  it('keeps the rollout successful when the audit row fails', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    rpc.mockResolvedValue({ error: { message: 'audit down' } });

    await expect(service.update('admin-1', dto())).resolves.toMatchObject({
      changed: true,
    });
    expect(logger).toHaveBeenCalledWith('Rollout audit row failed', {
      error: { message: 'audit down' },
    });
  });

  it('does not fail the rollout when the background tracks refresh rejects', async () => {
    sync.syncKind.mockRejectedValue(new Error('sync failed'));

    await expect(service.update('admin-1', dto())).resolves.toMatchObject({
      changed: true,
    });
  });

  it('maps a Google conflict to a 409 and leaves the edit uncommitted', async () => {
    getStatus = 409;

    const error = await service
      .update('admin-1', dto())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toEqual({
      error_code: ErrorCode.PLAY_UPSTREAM_ERROR,
      message:
        'Google Play is busy with another change. Refresh and try again.',
    });
    expect(commit).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it('maps a Google refusal of the change to a 422', async () => {
    getStatus = 400;

    const error = await service
      .update('admin-1', dto())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(422);
    expect((error as HttpException).getResponse()).toEqual({
      error_code: ErrorCode.PLAY_UPSTREAM_ERROR,
      message:
        'Google Play refused this change. Check the release in Play Console.',
    });
  });
});
