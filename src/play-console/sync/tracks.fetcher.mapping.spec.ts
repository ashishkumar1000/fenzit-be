import { fetchTracks } from './tracks.fetcher';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchTracks release notes and targeting', () => {
  let fetchMock: jest.SpyInstance;

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('maps localized release notes and country targeting with safe defaults', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/edits/e1/tracks'))
          return Promise.resolve(
            json({
              tracks: [
                {
                  track: 'production',
                  releases: [
                    {
                      status: 'inProgress',
                      versionCodes: ['10410'],
                      userFraction: 0.5,
                      releaseNotes: [
                        { language: 'en-IN', text: 'Bug fixes' },
                        {},
                      ],
                      countryTargeting: {
                        countries: ['IN'],
                        includeRestOfWorld: true,
                      },
                    },
                    {
                      status: 'draft',
                      versionCodes: ['10411'],
                      countryTargeting: { countries: ['IN'] },
                    },
                  ],
                },
              ],
            }),
          );
        if (url.endsWith('/tracks/production/releases'))
          return Promise.resolve(json({ releases: [] }));
        return Promise.reject(new Error(`unexpected URL ${url}`));
      });

    const rows = await fetchTracks({
      url: 'https://play.example/edits/e1',
      headers: { authorization: 'Bearer tok' },
    } as never);

    expect(rows[0].releases[0]).toMatchObject({
      status: 'inProgress',
      userFraction: 0.5,
      releaseNotes: [
        { language: 'en-IN', text: 'Bug fixes' },
        { language: '', text: '' },
      ],
      countryTargeting: { countries: ['IN'], includeRestOfWorld: true },
    });
    expect(rows[0].releases[1]).toMatchObject({
      releaseNotes: [],
      countryTargeting: { countries: ['IN'], includeRestOfWorld: false },
      userFraction: null,
      inAppUpdatePriority: 0,
    });
  });
});
