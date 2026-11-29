import {
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PlayAuthService } from './play-auth.service';
import { ReviewsQueryDto } from './dto/reviews-query.dto';
import { asPlayBadGateway } from './play-errors';
import {
  PLAY_PACKAGE_NAME,
  PUBLISHER_API,
  PlayApiError,
  playRequest,
} from './play-http';

/** The summary covers this window; the list itself goes back through all synced history. */
const WINDOW_DAYS = 90;
/** shortcut: the summary is worked out in JS over at most this many rows; move to a SQL aggregate past it. */
const SUMMARY_ROWS = 5000;
const COLUMNS =
  'review_id, author_name, star_rating, text, language, app_version_name, app_version_code, device, android_os_version, thumbs_up, review_updated_at, reply_text, reply_updated_at';

export interface ReviewRow {
  review_id: string;
  review_updated_at: string;
  [column: string]: unknown;
}

export interface ReviewsPage {
  items: ReviewRow[];
  nextCursor: string | null;
  summary: {
    count: number;
    avgStars: number | null;
    unreplied: number;
    byStar: number[];
  };
}

const fail = (message: string, code = ErrorCode.INTERNAL_SERVER_ERROR) =>
  new InternalServerErrorException({ error_code: code, message });

/** Reads synced reviews from our DB and sends replies to Google. */
@Injectable()
export class PlayReviewsService {
  private readonly logger = new Logger(PlayReviewsService.name);

  constructor(
    private readonly supabase: SupabaseClientFactory,
    private readonly auth: PlayAuthService,
  ) {}

  async list(q: ReviewsQueryDto): Promise<ReviewsPage> {
    const limit = q.limit ?? 25;
    const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();
    const db = this.supabase.createAdmin();

    let query = db
      .from('play_reviews')
      .select(COLUMNS)
      .order('review_updated_at', { ascending: false })
      .order('review_id', { ascending: false })
      .limit(limit + 1);
    if (q.stars)
      query = query.in('star_rating', q.stars.split(',').map(Number));
    if (q.replied === false) query = query.is('reply_text', null);
    if (q.replied === true) query = query.not('reply_text', 'is', null);
    if (q.versionCode) query = query.eq('app_version_code', q.versionCode);
    // Escaped so the staff's text cannot add wildcards (% _ *) or break the filter syntax.
    if (q.q)
      query = query.ilike('text', `%${q.q.replace(/[%_*\\,()"]/g, ' ')}%`);
    if (q.cursor) {
      const [at, id] = decodeCursor(q.cursor);
      query = query.or(
        // Quoted: review ids carry PostgREST reserved characters (gp:...).
        `review_updated_at.lt."${at}",and(review_updated_at.eq."${at}",review_id.lt."${id}")`,
      );
    }
    const { data, error } = await query;
    if (error || !data) {
      this.logger.error('Reading reviews failed', { error });
      throw fail('Failed to read reviews');
    }
    const rows = data as unknown as ReviewRow[];
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      summary: await this.summary(since),
    };
  }

  /** Over every synced review of the window, not just the page on screen. */
  private async summary(since: string): Promise<ReviewsPage['summary']> {
    const { data, error } = await this.supabase
      .createAdmin()
      .from('play_reviews')
      .select('star_rating, reply_text')
      .gte('review_updated_at', since)
      .limit(SUMMARY_ROWS);
    if (error || !data) {
      this.logger.error('Reading review summary failed', { error });
      throw fail('Failed to read reviews');
    }
    const byStar = [0, 0, 0, 0, 0];
    let total = 0;
    let unreplied = 0;
    for (const r of data as Array<{
      star_rating: number;
      reply_text: string | null;
    }>) {
      byStar[r.star_rating - 1] += 1;
      total += r.star_rating;
      if (r.reply_text === null) unreplied += 1;
    }
    const count = data.length;
    return {
      count,
      avgStars: count ? Math.round((total / count) * 10) / 10 : null,
      unreplied,
      byStar,
    };
  }

  /** Google overwrites an existing reply, so a retry is harmless. */
  async reply(
    actorId: string,
    reviewId: string,
    replyText: string,
  ): Promise<{ replyText: string; replyUpdatedAt: string }> {
    const db = this.supabase.createAdmin();
    const { data: found, error: findError } = await db
      .from('play_reviews')
      .select('review_id, star_rating, reply_text')
      .eq('review_id', reviewId)
      .maybeSingle();
    if (findError) throw fail('Failed to read the review');
    if (!found) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message:
          'That review is not in the synced list. Refresh and try again.',
      });
    }
    try {
      const token = await this.auth.accessToken();
      await playRequest(
        `${PUBLISHER_API}/${PLAY_PACKAGE_NAME}/reviews/${encodeURIComponent(reviewId)}:reply`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ replyText }),
        },
      );
    } catch (error) {
      if (error instanceof PlayApiError && error.status === 401)
        this.auth.forgetToken();
      // Google only takes replies to reviews it still lists (about the last 7 days).
      if (error instanceof PlayApiError && error.status === 404) {
        throw new HttpException(
          {
            error_code: ErrorCode.RESOURCE_NOT_FOUND,
            message: 'Google no longer accepts replies to this review.',
          },
          HttpStatus.NOT_FOUND,
        );
      }
      throw asPlayBadGateway(error);
    }
    const now = new Date().toISOString();
    const { error } = await db
      .from('play_reviews')
      .update({ reply_text: replyText, reply_updated_at: now })
      .eq('review_id', reviewId);
    // Google has the reply; the next sync repairs our copy, so this is not an error to staff.
    if (error) this.logger.error('Saving the reply copy failed', { error });
    await this.audit(actorId, reviewId, found);
    return { replyText, replyUpdatedAt: now };
  }

  /** The reply is public on the Play Store, so who sent it is recorded. The text itself is not. */
  private async audit(
    actorId: string,
    reviewId: string,
    review: { star_rating: number; reply_text: string | null },
  ) {
    const { error } = await this.supabase.createAdmin().rpc('write_audit_row', {
      p_actor: actorId,
      p_action: 'play.review.reply',
      p_tenant_id: null,
      p_target_user: null,
      p_details: {
        reviewId,
        stars: review.star_rating,
        edited: review.reply_text !== null,
      },
    });
    // The reply is already live; a missing audit row must not turn it into an error.
    if (error) this.logger.error('Reply audit row failed', { error });
  }
}

const encodeCursor = (r: ReviewRow) =>
  Buffer.from(JSON.stringify([r.review_updated_at, r.review_id])).toString(
    'base64url',
  );

function decodeCursor(cursor: string): [string, string] {
  try {
    const [at, id] = JSON.parse(
      Buffer.from(cursor, 'base64url').toString(),
    ) as unknown[];
    // Both go into a quoted filter value, so no quote, backslash or control character.
    if (
      typeof at === 'string' &&
      typeof id === 'string' &&
      /^[0-9TZ:.+-]+$/.test(at) &&
      /^[^"\\\p{Cc}]{1,200}$/u.test(id)
    ) {
      return [at, id];
    }
  } catch {
    // falls through
  }
  throw new HttpException(
    { error_code: ErrorCode.VALIDATION_ERROR, message: 'cursor is not valid' },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}
