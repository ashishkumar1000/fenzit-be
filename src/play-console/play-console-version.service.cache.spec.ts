import { PlayConsoleVersionService } from './play-console-version.service';
import type { PlayEditSession } from './play-edit-session';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PlayConsoleVersionService cache', () => {
  let fetchMock: jest.SpyInstance;
  let withEdit: jest.Mock;
  let service: PlayConsoleVersionService;

  beforeEach(() => {
    withEdit = jest.fn((fn: (edit: unknown) => Promise<unknown>) =>
      fn({
        url: 'https://play.example/edits/edit-1',
        headers: { authorization: 'Bearer tok' },
      }),
    );
    service = new PlayConsoleVersionService({
      withEdit,
    } as unknown as PlayEditSession);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        json({
          releases: [
            { status: 'completed', versionCodes: ['10410'] },
            { status: 'inProgress', versionCodes: ['10411'] },
          ],
        }),
      ),
    );
  });

  afterEach(() => {
    fetchMock.mockRestore();
    jest.restoreAllMocks();
  });

  it('serves the cached live version and forget() makes the next read ask Play again', async () => {
    await expect(service.latestLiveAndroidVersion()).resolves.toBe('1.4.10');
    await expect(service.latestLiveAndroidVersion()).resolves.toBe('1.4.10');
    expect(withEdit).toHaveBeenCalledTimes(1);

    service.forget();

    await expect(service.latestLiveAndroidVersion()).resolves.toBe('1.4.10');
    expect(withEdit).toHaveBeenCalledTimes(2);
  });
});
