import { fetchListing } from './listing.fetcher';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const edit = {
  url: 'https://play.example/edits/edit-1',
  headers: { authorization: 'Bearer tok' },
};

describe('fetchListing', () => {
  let fetchMock: jest.SpyInstance;

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('maps store details, localised listings and the country count', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/details'))
          return Promise.resolve(
            json({
              defaultLanguage: 'en-IN',
              contactEmail: 'help@fenzit.com',
              contactWebsite: 'https://fenzit.com',
            }),
          );
        if (url.endsWith('/listings'))
          return Promise.resolve(
            json({
              listings: [
                {
                  language: 'hi',
                  title: 'Fenzit',
                  shortDescription: 'Short',
                },
                {},
              ],
            }),
          );
        if (url.endsWith('/countryAvailability/production'))
          return Promise.resolve(json({ countries: ['IN', 'US'] }));
        return Promise.reject(new Error(`unexpected URL ${url}`));
      });

    await expect(fetchListing(edit as never)).resolves.toEqual({
      defaultLanguage: 'en-IN',
      contactEmail: 'help@fenzit.com',
      contactWebsite: 'https://fenzit.com',
      listings: [
        { language: 'hi', title: 'Fenzit', shortDescription: 'Short' },
        { language: '', title: '', shortDescription: '' },
      ],
      countries: 2,
    });
  });

  it('falls back to nulls and empty lists when fields and country availability are missing', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/details')) return Promise.resolve(json({}));
        if (url.endsWith('/listings')) return Promise.resolve(json({}));
        if (url.endsWith('/countryAvailability/production'))
          return Promise.resolve(json({}, 404));
        return Promise.reject(new Error(`unexpected URL ${url}`));
      });

    await expect(fetchListing(edit as never)).resolves.toEqual({
      defaultLanguage: null,
      contactEmail: null,
      contactWebsite: null,
      listings: [],
      countries: null,
    });
  });
});
