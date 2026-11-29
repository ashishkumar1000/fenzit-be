import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { PlayAuthService } from './play-auth.service';
import { PlayConsoleVersionService } from './play-console-version.service';
import { AdminPlayController } from './admin-play.controller';
import { PlayReviewsService } from './play-reviews.service';
import { PlayRolloutService } from './play-rollout.service';
import { PlayEditSession } from './play-edit-session';
import { PlaySyncService } from './sync/play-sync.service';
import { ReviewsFetcher } from './sync/reviews.fetcher';
import { SnapshotRepo } from './sync/snapshot.repo';

/** Google Play client: auth, the edit lock, the live-version read and the sync. */
@Module({
  imports: [SupabaseModule],
  controllers: [AdminPlayController],
  providers: [
    PlayReviewsService,
    PlayRolloutService,
    PlayAuthService,
    PlayEditSession,
    PlayConsoleVersionService,
    SnapshotRepo,
    ReviewsFetcher,
    PlaySyncService,
  ],
  exports: [
    PlayAuthService,
    PlayEditSession,
    PlayConsoleVersionService,
    SnapshotRepo,
    PlaySyncService,
  ],
})
export class PlayConsoleModule {}
