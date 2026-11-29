import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlayAuthService } from '../play-auth.service';
import { PLAY_SYNC_SCHEDULE } from './play-sync.config';
import { PlayEditSession } from '../play-edit-session';
import { PlayApiError } from '../play-http';
import { fetchAnomalies } from './anomalies.fetcher';
import { fetchIssues } from './issues.fetcher';
import { fetchListing } from './listing.fetcher';
import { ReviewsFetcher } from './reviews.fetcher';
import { SnapshotKind, SnapshotRepo } from './snapshot.repo';
import { fetchTracks } from './tracks.fetcher';
import { fetchVitals } from './vitals.fetcher';

const MIN = 60_000;
/** How often we look at the clock; the work itself only runs in the slots. */
const TICK_MS = 5 * MIN;
/** A staff "Refresh" may hit Google at most this often per kind (keeps reviews under 200 GET/hour). */
const MANUAL_REFRESH_GAP_MS = 10 * MIN;

export const SYNC_KINDS: SnapshotKind[] = [
  'tracks',
  'reviews',
  'vitals',
  'issues',
  'anomalies',
  'listing',
];
/** Why a kind failed, in the words the staff API uses. */
export type SyncError = 'permission' | 'unavailable';

/**
 * Keeps `play_snapshots` and `play_reviews` fresh so staff pages never wait on
 * Google. A failing kind keeps its last good payload and only records the error.
 * Armed only when PLAY_SYNC_ENABLED=true and the dashboard account is set.
 *
 * Runs only in the quiet-hour slots of play-sync.config.ts. No sync at boot, so a
 * deploy at peak time costs nothing; the staff Refresh button fills an empty page.
 *
 * shortcut: the last-run slot is in memory (single Render instance, D9); a restart
 * inside a slot hour syncs that slot once more.
 */
@Injectable()
export class PlaySyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlaySyncService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** The slot that already ran (date + hour), so each slot runs once. */
  private lastSlot: string | null = null;
  private readonly lastManualAt = new Map<SnapshotKind, number>();

  constructor(
    private readonly auth: PlayAuthService,
    private readonly edits: PlayEditSession,
    private readonly snapshots: SnapshotRepo,
    private readonly reviews: ReviewsFetcher,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    // Read through Joi's converted value, so TRUE / True count too.
    if (
      this.config.get<boolean>('PLAY_SYNC_ENABLED') !== true ||
      !this.auth.isConfigured()
    ) {
      this.logger.log(
        'Play sync is off (PLAY_SYNC_ENABLED or credentials missing)',
      );
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Staff "Refresh": starts the kinds not refreshed in the last 10 minutes in the
   * background and answers at once. The page polls the reads for a newer fetchedAt;
   * a failure shows there as `error`. A failed kind may be retried straight away.
   */
  refresh(kinds: SnapshotKind[]): {
    started: SnapshotKind[];
    skipped: SnapshotKind[];
  } {
    const now = Date.now();
    const due = kinds.filter(
      (k) => now - (this.lastManualAt.get(k) ?? 0) >= MANUAL_REFRESH_GAP_MS,
    );
    due.forEach((k) => this.lastManualAt.set(k, now));
    void (async () => {
      for (const kind of due) {
        if ((await this.syncKind(kind)) !== null)
          this.lastManualAt.delete(kind);
      }
    })();
    return { started: due, skipped: kinds.filter((k) => !due.includes(k)) };
  }

  /** One kind, now. Never throws: a failure is stored (best effort) and returned. */
  async syncKind(kind: SnapshotKind): Promise<SyncError | null> {
    try {
      await this.snapshots.save(kind, await this.fetch(kind));
      return null;
    } catch (error) {
      const denied =
        error instanceof PlayApiError &&
        (error.status === 401 || error.status === 403);
      if (error instanceof PlayApiError && error.status === 401)
        this.auth.forgetToken();
      const reason: SyncError = denied ? 'permission' : 'unavailable';
      this.logger.warn(`Play sync of ${kind} failed: ${reason}`);
      await this.snapshots
        .fail(kind, reason)
        .catch(() =>
          this.logger.error(`Recording the ${kind} sync failure failed`),
        );
      return reason;
    }
  }

  private async tick(): Promise<void> {
    const slot = currentSlot();
    if (!slot || slot === this.lastSlot || this.running) return;
    this.running = true;
    this.lastSlot = slot;
    try {
      for (const kind of SYNC_KINDS) await this.syncKind(kind);
    } finally {
      this.running = false;
    }
  }

  private async fetch(kind: SnapshotKind): Promise<unknown> {
    if (kind === 'tracks') return this.edits.withEdit(fetchTracks);
    if (kind === 'listing') return this.edits.withEdit(fetchListing);
    const headers = {
      authorization: `Bearer ${await this.auth.accessToken()}`,
    };
    if (kind === 'vitals') return fetchVitals(headers);
    if (kind === 'issues') return fetchIssues(headers);
    if (kind === 'anomalies') return fetchAnomalies(headers);
    return { synced: await this.reviews.sync(headers) };
  }
}

/** "YYYY-MM-DD HH" when now is inside a configured hour, else null. */
function currentSlot(now = new Date()): string | null {
  const { timeZone, hours } = PLAY_SYNC_SCHEDULE;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = Number(get('hour'));
  return hours.includes(hour)
    ? `${get('year')}-${get('month')}-${get('day')} ${get('hour')}`
    : null;
}
