import { PlayEdit } from '../play-edit-session';
import { playRequest } from '../play-http';

export interface ListingPayload {
  defaultLanguage: string | null;
  contactEmail: string | null;
  contactWebsite: string | null;
  listings: Array<{
    language: string;
    title: string;
    shortDescription: string;
  }>;
  countries: number | null;
}

/** Store listing text, contact details and country count (edit read). */
export async function fetchListing(edit: PlayEdit): Promise<ListingPayload> {
  const get = <T>(path: string) =>
    playRequest<T>(`${edit.url}/${path}`, { headers: edit.headers });
  const [details, listings, countries] = await Promise.all([
    get<{
      defaultLanguage?: string;
      contactEmail?: string;
      contactWebsite?: string;
    }>('details'),
    get<{
      listings?: Array<{
        language?: string;
        title?: string;
        shortDescription?: string;
      }>;
    }>('listings'),
    // Not every app has country availability set; that is not a sync failure.
    get<{ countries?: unknown[] }>('countryAvailability/production').catch(
      () => undefined,
    ),
  ]);
  return {
    defaultLanguage: details?.defaultLanguage ?? null,
    contactEmail: details?.contactEmail ?? null,
    contactWebsite: details?.contactWebsite ?? null,
    listings: (listings?.listings ?? []).map((l) => ({
      language: l.language ?? '',
      title: l.title ?? '',
      shortDescription: l.shortDescription ?? '',
    })),
    countries: countries?.countries ? countries.countries.length : null,
  };
}
