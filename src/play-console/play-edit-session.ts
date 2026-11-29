import { Injectable } from '@nestjs/common';
import { PlayAuthService } from './play-auth.service';
import {
  PLAY_PACKAGE_NAME,
  PlayApiError,
  PUBLISHER_API,
  playRequest,
  PlayUnavailableError,
} from './play-http';

/** What a `withEdit` callback gets: the edit's base URL and auth header. */
export interface PlayEdit {
  /** `.../applications/{pkg}/edits/{editId}` */
  url: string;
  headers: { authorization: string };
  /** Commits the edit (publishes the change). Call at most once. */
  commit(): Promise<void>;
}

const EDITS_URL = `${PUBLISHER_API}/${PLAY_PACKAGE_NAME}/edits`;

/**
 * The only way to open a Play edit. Google allows one open edit per service
 * account and a new one invalidates the old, so edits run one at a time in
 * this process (promise-chain lock). An edit that was not committed, or whose
 * callback failed, is deleted.
 *
 * shortcut: in-process lock only (owner decision D9); if Render ever runs more
 * than one instance, move to a DB advisory lock.
 */
@Injectable()
export class PlayEditSession {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly auth: PlayAuthService) {}

  withEdit<T>(fn: (edit: PlayEdit) => Promise<T>): Promise<T> {
    const run = this.tail.then(
      () => this.run(fn),
      () => this.run(fn),
    );
    // The next caller waits for this one, whether it succeeds or fails.
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async run<T>(fn: (edit: PlayEdit) => Promise<T>): Promise<T> {
    const token = await this.auth.accessToken();
    const headers = { authorization: `Bearer ${token}` };
    const created = await playRequest<{ id?: string }>(EDITS_URL, {
      method: 'POST',
      headers,
    });
    if (!created?.id)
      throw new PlayUnavailableError('Play returned no edit id');
    const url = `${EDITS_URL}/${created.id}`;
    let committed = false;
    const edit: PlayEdit = {
      url,
      headers,
      commit: async () => {
        await playRequest(`${url}:commit`, { method: 'POST', headers });
        committed = true;
      },
    };
    try {
      return await fn(edit);
    } catch (error) {
      if (error instanceof PlayApiError && error.status === 401)
        this.auth.forgetToken();
      throw error;
    } finally {
      if (!committed) {
        // A failure here does not change the answer; Google expires edits anyway.
        await playRequest(url, { method: 'DELETE', headers }).catch(
          () => undefined,
        );
      }
    }
  }
}
