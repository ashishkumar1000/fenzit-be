import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { RefreshDto } from './dto/refresh.dto';
import { ReplyDto } from './dto/reply.dto';
import { ReviewsQueryDto } from './dto/reviews-query.dto';
import { RolloutDto } from './dto/rollout.dto';
import { PlayAuthService } from './play-auth.service';
import { PlayReviewsService } from './play-reviews.service';
import { PlayRolloutService } from './play-rollout.service';
import { Envelope, envelopeOf } from './snapshot-view';
import { PlaySyncService, SYNC_KINDS } from './sync/play-sync.service';
import { SnapshotRepo } from './sync/snapshot.repo';

/** Play's own "bad behaviour" lines (28-day, user-weighted), as fractions. */
const THRESHOLDS = { crash: 0.0109, anr: 0.0047 };

/** Fenzit staff only: Google Play data (read from our sync) and its few writes. */
@ApiTags('Admin')
@ApiBearerAuth()
@Controller('admin/play')
export class AdminPlayController {
  constructor(
    private readonly snapshots: SnapshotRepo,
    private readonly auth: PlayAuthService,
    private readonly reviews: PlayReviewsService,
    private readonly rollout: PlayRolloutService,
    private readonly sync: PlaySyncService,
  ) {}

  @Get('overview')
  @Can('play_console.read')
  @ApiOperation({ summary: 'Tracks, store listing and anomalies (synced)' })
  async overview(): Promise<{
    tracks: Envelope;
    listing: Envelope;
    anomalies: Envelope;
  }> {
    const rows = await this.snapshots.readAll();
    const ok = this.auth.isConfigured();
    return {
      tracks: envelopeOf(rows, 'tracks', ok),
      listing: envelopeOf(rows, 'listing', ok),
      anomalies: envelopeOf(rows, 'anomalies', ok),
    };
  }

  @Get('vitals')
  @Can('play_console.read')
  @ApiOperation({
    summary: 'Android vitals, top issues and thresholds (synced)',
  })
  async vitals(): Promise<{
    vitals: Envelope;
    issues: Envelope;
    thresholds: typeof THRESHOLDS;
  }> {
    const rows = await this.snapshots.readAll();
    const ok = this.auth.isConfigured();
    return {
      vitals: envelopeOf(rows, 'vitals', ok),
      issues: envelopeOf(rows, 'issues', ok),
      thresholds: THRESHOLDS,
    };
  }

  @Get('reviews')
  @Can('play_console.read')
  @ApiOperation({ summary: 'Synced reviews, newest first, with a summary' })
  async listReviews(@Query() query: ReviewsQueryDto) {
    const rows = await this.snapshots.readAll();
    return {
      ...(await this.reviews.list(query)),
      sync: envelopeOf(rows, 'reviews', this.auth.isConfigured()),
    };
  }

  @Post('reviews/:reviewId/reply')
  @Can('play_console.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reply to a review, or change the reply' })
  reply(
    @CurrentUser() user: RequestUser,
    @Param('reviewId') reviewId: string,
    @Body() dto: ReplyDto,
  ) {
    return this.reviews.reply(user.userId, reviewId, dto.replyText);
  }

  @Post('releases/production/rollout')
  @Can('play_console.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Grow, halt, resume or complete the production rollout',
  })
  updateRollout(@CurrentUser() user: RequestUser, @Body() dto: RolloutDto) {
    return this.rollout.update(user.userId, dto);
  }

  @Post('refresh')
  @Can('play_console.read')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Start a sync from Google in the background (each kind at most once per 10 minutes); poll the reads for a new fetchedAt',
  })
  refresh(@Body() dto: RefreshDto) {
    return this.sync.refresh(dto.kinds ?? SYNC_KINDS);
  }
}
