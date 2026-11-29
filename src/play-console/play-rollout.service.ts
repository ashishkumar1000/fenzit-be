import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RolloutDto } from './dto/rollout.dto';
import { asPlayBadGateway } from './play-errors';
import { PlayConsoleVersionService } from './play-console-version.service';
import { PlayEditSession } from './play-edit-session';
import { playRequest } from './play-http';
import { PlaySyncService } from './sync/play-sync.service';

interface Release {
  versionCodes?: string[];
  status?: string;
  userFraction?: number;
  [other: string]: unknown;
}

type Outcome = { changed: boolean; releases: Release[]; to: Release };

export interface RolloutResult {
  changed: boolean;
  status: string;
  userFraction: number | null;
}

const unprocessable = (message: string) =>
  new HttpException(
    { error_code: ErrorCode.VALIDATION_ERROR, message },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );

const stale = () =>
  new HttpException(
    {
      error_code: ErrorCode.ROLLOUT_STALE,
      message:
        'The production rollout changed since you opened this page. Refresh and try again.',
    },
    HttpStatus.CONFLICT,
  );

/**
 * Applies one rollout action to the production track inside a single Play
 * edit. Idempotent by target: a repeat that is already true answers 200
 * without writing to Google. Full release objects are sent back as read, so
 * notes and priority are never lost.
 */
@Injectable()
export class PlayRolloutService {
  private readonly logger = new Logger(PlayRolloutService.name);

  constructor(
    private readonly edits: PlayEditSession,
    private readonly sync: PlaySyncService,
    private readonly supabase: SupabaseClientFactory,
    private readonly liveVersion: PlayConsoleVersionService,
  ) {}

  async update(actorId: string, dto: RolloutDto): Promise<RolloutResult> {
    let outcome: Outcome;
    let from: Release | undefined;
    try {
      outcome = await this.edits.withEdit(async (edit) => {
        const url = `${edit.url}/tracks/production`;
        const track = await playRequest<{ releases?: Release[] }>(url, {
          headers: edit.headers,
        });
        const releases = track?.releases ?? [];
        from = releases.find(
          (r) => isOpen(r) && holds(r, dto.expectedVersionCode),
        );
        const result = apply(releases, dto);
        if (!result.changed) return result;
        await playRequest(url, {
          method: 'PUT',
          headers: { ...edit.headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            track: 'production',
            releases: result.releases,
          }),
        });
        await edit.commit();
        return result;
      });
    } catch (error) {
      throw asPlayBadGateway(error);
    }
    if (outcome.changed) {
      await this.audit(actorId, dto, from, outcome.to);
      // A completed rollout changes the live version the min-version guard reads.
      this.liveVersion.forget();
      // Background: the tracks snapshot catches up a few seconds later.
      void this.sync.syncKind('tracks').catch(() => undefined);
    }
    return {
      changed: outcome.changed,
      status: outcome.to.status ?? 'unknown',
      userFraction: outcome.to.userFraction ?? null,
    };
  }

  private async audit(
    actorId: string,
    dto: RolloutDto,
    from: Release | undefined,
    to: Release,
  ) {
    const { error } = await this.supabase.createAdmin().rpc('write_audit_row', {
      p_actor: actorId,
      p_action: 'play.rollout.update',
      p_tenant_id: null,
      p_target_user: null,
      p_details: {
        action: dto.action,
        versionCode: dto.expectedVersionCode,
        fromFraction: from?.userFraction ?? null,
        toFraction: to.userFraction ?? null,
      },
    });
    // The rollout already happened; a missing audit row must not turn it into an error.
    if (error) this.logger.error('Rollout audit row failed', { error });
  }
}

const isOpen = (r: Release) =>
  r.status === 'inProgress' || r.status === 'halted';
const holds = (r: Release, code: number) =>
  (r.versionCodes ?? []).includes(String(code));

/** Pure transition table. Throws 409 / 422; never touches Google. */
export function apply(releases: Release[], dto: RolloutDto): Outcome {
  const { action, expectedVersionCode: code, userFraction: fraction } = dto;
  const done = releases.find((r) => r.status === 'completed' && holds(r, code));
  if (action === 'complete' && done)
    return { changed: false, releases, to: done };

  const active = releases.find(isOpen);
  if (!active || !holds(active, code)) throw stale();
  const keep = releases.filter((r) => r !== active);
  const next = (patch: Release): Outcome => ({
    changed: true,
    releases: [...keep, { ...active, ...patch }],
    to: { ...active, ...patch },
  });
  const current = active.userFraction;
  if ((action === 'halt' || action === 'complete') && fraction !== undefined) {
    throw unprocessable('Halt and complete do not take a share.');
  }

  if (action === 'halt') {
    return active.status === 'halted'
      ? { changed: false, releases, to: active }
      : next({ status: 'halted' });
  }
  // Resume of a running release with a share is just a share change.
  const resumeRunning = action === 'resume' && active.status === 'inProgress';
  if (action === 'resume' && !resumeRunning) {
    const share = fraction ?? current;
    if (share === undefined)
      throw unprocessable('Choose a share between 1% and 99%.');
    if (current !== undefined && share < current) {
      throw unprocessable(
        'A resumed rollout cannot go below its current share.',
      );
    }
    return next({ status: 'inProgress', userFraction: share });
  }
  if (action === 'set_fraction' || resumeRunning) {
    if (fraction === undefined) {
      if (resumeRunning) return { changed: false, releases, to: active };
      throw unprocessable('Choose a share between 1% and 99%.');
    }
    if (active.status !== 'inProgress')
      throw unprocessable('Resume the rollout before changing its share.');
    if (fraction === current) return { changed: false, releases, to: active };
    if (current !== undefined && fraction < current)
      throw unprocessable('A rollout share can only go up.');
    return next({ userFraction: fraction });
  }
  // complete: everyone gets it; the previous full release is replaced.
  const full: Release = { ...active, status: 'completed' };
  delete full.userFraction;
  return {
    changed: true,
    releases: [...keep.filter((r) => r.status !== 'completed'), full],
    to: full,
  };
}
