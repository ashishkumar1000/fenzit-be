import { Injectable } from '@nestjs/common';
import { PlayEditSession } from './play-edit-session';
import { playRequest, PlayUnavailableError } from './play-http';

export {
  PLAY_PACKAGE_NAME,
  PlayApiError,
  PlayUnavailableError,
} from './play-http';

const CACHE_TTL_MS = 5 * 60_000;

interface PlayTrack {
  releases?: Array<{ status?: string; versionCodes?: string[] }>;
}

/**
 * Version code → version name, per android/app/build.gradle:
 * versionCode = 10000*major + 100*minor + patch (1.4.3 → 10403).
 */
export function versionFromCode(code: number): string {
  const major = Math.floor(code / 10000);
  const minor = Math.floor((code % 10000) / 100);
  const patch = code % 100;
  return `${major}.${minor}.${patch}`;
}

/** Numeric compare of dot segments: > 0 if `a` is newer, < 0 if `b` is, 0 if equal. */
export function compareVersionNames(a: string, b: string): number {
  const parse = (v: string) => v.split('.').map((p) => parseInt(p, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Reads the Android version live on Google Play (production track). Read-only:
 * an edit is opened to read the track and then deleted; nothing is published.
 *
 * Only releases with status "completed" count (full rollout). A version still
 * in a staged rollout is not what users are told is live. Answers are cached
 * for a few minutes so saves do not depend on Play on every request.
 */
@Injectable()
export class PlayConsoleVersionService {
  private cache: { version: string; fetchedAtMs: number } | null = null;

  constructor(private readonly edits: PlayEditSession) {}

  /**
   * `fresh` skips the cache: a save guard must ask Google, not a stale answer
   * (a halted rollout can lower the live version within the cache window).
   */
  async latestLiveAndroidVersion(
    opts: { fresh?: boolean } = {},
  ): Promise<string> {
    if (
      !opts.fresh &&
      this.cache &&
      Date.now() - this.cache.fetchedAtMs < CACHE_TTL_MS
    ) {
      return this.cache.version;
    }
    const version = await this.edits.withEdit(async (edit) => {
      const track = await playRequest<PlayTrack>(
        `${edit.url}/tracks/production`,
        { headers: edit.headers },
      );
      return liveVersionOf(track);
    });
    this.cache = { version, fetchedAtMs: Date.now() };
    return version;
  }

  /** Drops the cached answer, e.g. right after a rollout was completed. */
  forget(): void {
    this.cache = null;
  }
}

function liveVersionOf(track: PlayTrack | undefined): string {
  const codes = (track?.releases ?? [])
    .filter((r) => r.status === 'completed')
    // Only plain digits count: "1e9" or "" must not overstate the live version.
    .flatMap((r) =>
      (r.versionCodes ?? []).filter((c) => /^\d+$/.test(c)).map(Number),
    )
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  if (codes.length === 0) {
    throw new PlayUnavailableError(
      'No fully rolled-out production release on Google Play',
    );
  }
  return versionFromCode(Math.max(...codes));
}
