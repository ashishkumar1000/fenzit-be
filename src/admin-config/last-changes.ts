import { Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { AppRoadblocksConfigView } from './admin-config.service';

/** Newest change per settings card: when, and the name of who made it. */
export async function lastChanges(
  supabaseFactory: SupabaseClientFactory,
  logger: Logger,
  sectionKeys: Record<string, string[]>,
  rows: Array<{ key: string; updated_at: string; updated_by: string | null }>,
): Promise<AppRoadblocksConfigView['lastChange']> {
  const newest = (keys: string[]) =>
    rows
      .filter((r) => keys.includes(r.key))
      // Compare as instants: timestamps can arrive with different offsets or fraction lengths.
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
  const picked = Object.fromEntries(
    Object.entries(sectionKeys).map(([name, keys]) => [name, newest(keys)]),
  );
  const ids = [
    ...new Set(
      Object.values(picked)
        .map((r) => r?.updated_by)
        .filter(Boolean),
    ),
  ];
  const names = new Map<string, string | null>();
  if (ids.length) {
    const { data, error } = await supabaseFactory
      .createAdmin()
      .from('users')
      .select('id, name')
      .in('id', ids as string[]);
    // Names are a nicety: the page still loads, just without them.
    if (error) logger.warn('Reading "last changed by" names failed', { error });
    for (const u of (data ?? []) as Array<{
      id: string;
      name: string | null;
    }>)
      names.set(u.id, u.name);
  }
  const view = (r?: { updated_at: string; updated_by: string | null }) =>
    // byName is null when the change came from outside the API or the user is gone.
    r
      ? {
          at: r.updated_at,
          byName: r.updated_by ? (names.get(r.updated_by) ?? null) : null,
        }
      : null;
  return {
    android: view(picked.android),
    ios: view(picked.ios),
    support: view(picked.support),
    app: view(picked.app),
  };
}
