import { PlayEdit } from '../play-edit-session';
import { PLAY_PACKAGE_NAME, PUBLISHER_API, playRequest } from '../play-http';

interface ApiRelease {
  name?: string;
  versionCodes?: string[];
  status?: string;
  userFraction?: number;
  inAppUpdatePriority?: number;
  releaseNotes?: Array<{ language?: string; text?: string }>;
  countryTargeting?: { countries?: string[]; includeRestOfWorld?: boolean };
}

export interface TrackRelease {
  name: string | null;
  versionCodes: number[];
  /** draft | inProgress | halted | completed */
  status: string;
  userFraction: number | null;
  inAppUpdatePriority: number;
  releaseNotes: Array<{ language: string; text: string }>;
  /** Null = the release goes to every country the app is in. */
  countryTargeting: { countries: string[]; includeRestOfWorld: boolean } | null;
  /** Review state from tracks.releases.list; null when Play does not list it. */
  lifecycle: string | null;
}

export interface TrackRow {
  track: string;
  releases: TrackRelease[];
}

/** Rollout %, status and notes for every track (edit read, nothing is changed). */
export async function fetchTracks(edit: PlayEdit): Promise<TrackRow[]> {
  const res = await playRequest<{
    tracks?: Array<{ track?: string; releases?: ApiRelease[] }>;
  }>(`${edit.url}/tracks`, { headers: edit.headers });
  const rows: TrackRow[] = [];
  for (const t of res?.tracks ?? []) {
    if (!t.track) continue;
    const lifecycle = await lifecycleByVersion(edit.headers, t.track);
    rows.push({
      track: t.track,
      releases: (t.releases ?? []).map((r) => {
        // Plain digits only, the same rule as the live-version read.
        const codes = (r.versionCodes ?? [])
          .filter((c) => /^\d+$/.test(c))
          .map(Number)
          .filter((n) => Number.isSafeInteger(n) && n > 0);
        return {
          name: r.name ?? null,
          versionCodes: codes,
          status: r.status ?? 'statusUnspecified',
          userFraction: r.userFraction ?? null,
          inAppUpdatePriority: r.inAppUpdatePriority ?? 0,
          releaseNotes: (r.releaseNotes ?? []).map((n) => ({
            language: n.language ?? '',
            text: n.text ?? '',
          })),
          countryTargeting: r.countryTargeting
            ? {
                countries: r.countryTargeting.countries ?? [],
                includeRestOfWorld:
                  r.countryTargeting.includeRestOfWorld ?? false,
              }
            : null,
          lifecycle: codes.map((c) => lifecycle.get(c)).find(Boolean) ?? null,
        };
      }),
    });
  }
  return rows;
}

/** versionCode → review state (IN_REVIEW, NOT_APPROVED, ...). Best effort. */
async function lifecycleByVersion(
  headers: Record<string, string>,
  track: string,
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  try {
    const res = await playRequest<{
      releases?: Array<{
        releaseLifecycleState?: string;
        activeArtifacts?: Array<{ versionCode?: number | string }>;
      }>;
    }>(
      `${PUBLISHER_API}/${PLAY_PACKAGE_NAME}/tracks/${encodeURIComponent(track)}/releases`,
      {
        headers,
      },
    );
    for (const r of res?.releases ?? []) {
      const state = r.releaseLifecycleState?.replace(
        'RELEASE_LIFECYCLE_STATE_',
        '',
      );
      for (const a of r.activeArtifacts ?? []) {
        if (state) out.set(Number(a.versionCode), state);
      }
    }
  } catch {
    // The status pill just falls back to the plain track status.
    return new Map();
  }
  return out;
}
