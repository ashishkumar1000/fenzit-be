import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../../common/factories/supabase-client.factory';
import { PLAY_PACKAGE_NAME, PUBLISHER_API, playRequest } from '../play-http';

interface ApiTimestamp {
  seconds?: string;
  nanos?: number;
}
interface ApiReview {
  reviewId?: string;
  authorName?: string;
  comments?: Array<{
    userComment?: {
      text?: string;
      lastModified?: ApiTimestamp;
      starRating?: number;
      reviewerLanguage?: string;
      device?: string;
      androidOsVersion?: number;
      appVersionCode?: number;
      appVersionName?: string;
      thumbsUpCount?: number;
    };
    developerComment?: { text?: string; lastModified?: ApiTimestamp };
  }>;
}

/** 10 pages of 100 per sync; with Refresh at most every 10 min this stays under 200 GET/hour. */
const MAX_PAGES = 10;
const iso = (t?: ApiTimestamp) =>
  t?.seconds ? new Date(Number(t.seconds) * 1000).toISOString() : null;

/** Pulls the reviews Google still shares (last 7 days) and upserts them. */
@Injectable()
export class ReviewsFetcher {
  private readonly logger = new Logger(ReviewsFetcher.name);

  constructor(private readonly supabase: SupabaseClientFactory) {}

  async sync(headers: Record<string, string>): Promise<number> {
    // Keyed by id: a review edited while paging can show up on two pages.
    const rows = new Map<string, Record<string, unknown>>();
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({ maxResults: '100' });
      if (token) qs.set('token', token);
      const res = await playRequest<{
        reviews?: ApiReview[];
        tokenPagination?: { nextPageToken?: string };
      }>(`${PUBLISHER_API}/${PLAY_PACKAGE_NAME}/reviews?${qs}`, { headers });
      for (const r of res?.reviews ?? []) {
        const row = toRow(r);
        if (row) rows.set(row.review_id as string, row);
      }
      token = res?.tokenPagination?.nextPageToken;
      if (!token) break;
    }
    if (token)
      this.logger.warn(
        `Reviews sync stopped at ${MAX_PAGES} pages; older ones wait for the next run`,
      );
    if (rows.size === 0) return 0;
    const { error } = await this.supabase
      .createAdmin()
      .from('play_reviews')
      .upsert([...rows.values()], { onConflict: 'review_id' });
    if (error) {
      this.logger.error('Saving Play reviews failed', { error });
      throw new Error('Saving reviews failed');
    }
    return rows.size;
  }
}

function toRow(r: ApiReview): Record<string, unknown> | null {
  const user = r.comments?.find((c) => c.userComment)?.userComment;
  const dev = r.comments?.find((c) => c.developerComment)?.developerComment;
  const updated = iso(user?.lastModified);
  const stars = user?.starRating;
  if (
    !r.reviewId ||
    !user?.text ||
    !updated ||
    !stars ||
    stars < 1 ||
    stars > 5
  ) {
    return null;
  }
  return {
    review_id: r.reviewId,
    author_name: r.authorName ?? null,
    star_rating: stars,
    text: user.text,
    language: user.reviewerLanguage ?? null,
    app_version_name: user.appVersionName ?? null,
    app_version_code: user.appVersionCode ?? null,
    device: user.device ?? null,
    android_os_version: user.androidOsVersion ?? null,
    thumbs_up: user.thumbsUpCount ?? 0,
    review_updated_at: updated,
    reply_text: dev?.text ?? null,
    reply_updated_at: iso(dev?.lastModified),
    synced_at: new Date().toISOString(),
  };
}
