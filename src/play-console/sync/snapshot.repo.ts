import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { SupabaseClientFactory } from '../../common/factories/supabase-client.factory';

export type SnapshotKind =
  'tracks' | 'listing' | 'vitals' | 'issues' | 'anomalies' | 'reviews';

export interface SnapshotRow {
  kind: SnapshotKind;
  payload: unknown;
  fetched_at: string;
  last_error: string | null;
  last_error_at: string | null;
}

/** Read/write of `play_snapshots`. A failed sync keeps the last good payload. */
@Injectable()
export class SnapshotRepo {
  private readonly logger = new Logger(SnapshotRepo.name);

  constructor(private readonly supabase: SupabaseClientFactory) {}

  async save(kind: SnapshotKind, payload: unknown): Promise<void> {
    const { error } = await this.supabase
      .createAdmin()
      .from('play_snapshots')
      .upsert(
        {
          kind,
          payload,
          fetched_at: new Date().toISOString(),
          last_error: null,
          last_error_at: null,
        },
        { onConflict: 'kind' },
      );
    if (error) {
      this.logger.error(`Saving ${kind} snapshot failed`, { error });
      throw new Error(`Saving ${kind} snapshot failed`);
    }
  }

  /** Records the failure only; the payload column is left as it was. */
  async fail(kind: SnapshotKind, message: string): Promise<void> {
    const db = this.supabase.createAdmin().from('play_snapshots');
    const at = new Date().toISOString();
    const { data, error } = await db
      .update({ last_error: message, last_error_at: at })
      .eq('kind', kind)
      .select('kind');
    if (error) throw new Error(`Recording ${kind} failure failed`);
    if (data?.length) return;
    // First ever sync failed: no row to update, so make one with an empty payload.
    const { error: insertError } = await this.supabase
      .createAdmin()
      .from('play_snapshots')
      .upsert(
        {
          kind,
          payload: null,
          fetched_at: at,
          last_error: message,
          last_error_at: at,
        },
        { onConflict: 'kind', ignoreDuplicates: true },
      );
    if (insertError) throw new Error(`Recording ${kind} failure failed`);
  }

  async readAll(): Promise<SnapshotRow[]> {
    const { data, error } = await this.supabase
      .createAdmin()
      .from('play_snapshots')
      .select('kind, payload, fetched_at, last_error, last_error_at');
    if (error || !data) {
      this.logger.error('Reading Play snapshots failed', { error });
      // An empty list would look like "never synced"; say it failed instead.
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the Play data',
      });
    }
    return data;
  }
}
