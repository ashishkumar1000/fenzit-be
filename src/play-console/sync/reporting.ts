import { PLAY_PACKAGE_NAME, REPORTING_API, playRequest } from '../play-http';

/** google.type.DateTime as the Reporting API sends and accepts it. */
export interface ApiDateTime {
  year: number;
  month: number;
  day: number;
  hours?: number;
  timeZone?: { id: string };
}

export interface MetricsRow {
  startTime?: ApiDateTime;
  dimensions?: Array<{
    dimension: string;
    stringValue?: string;
    int64Value?: string;
  }>;
  metrics?: Array<{ metric: string; decimalValue?: { value: string } }>;
}

const LA = 'America/Los_Angeles';
const base = `${REPORTING_API}/apps/${PLAY_PACKAGE_NAME}`;

export const dateKey = (d: ApiDateTime) =>
  `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;

export function shiftDays(d: ApiDateTime, days: number): ApiDateTime {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    timeZone: { id: LA },
  };
}

/** Number of one metric in a row, or null when absent or not a number. */
export function metricOf(row: MetricsRow, name: string): number | null {
  const raw = row.metrics?.find((m) => m.metric === name)?.decimalValue?.value;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function dimensionOf(row: MetricsRow, name: string): string | null {
  const d = row.dimensions?.find((x) => x.dimension === name);
  return d?.stringValue ?? d?.int64Value ?? null;
}

/** Newest day with data (exclusive end), reusable as `timelineSpec.endTime`. */
export async function latestEnd(
  headers: Record<string, string>,
  set: string,
): Promise<ApiDateTime> {
  const info = await playRequest<{
    freshnessInfo?: {
      freshnesses?: Array<{
        aggregationPeriod?: string;
        latestEndTime?: ApiDateTime;
      }>;
    };
  }>(`${base}/${set}`, { headers });
  const end = info?.freshnessInfo?.freshnesses?.find(
    (f) => f.aggregationPeriod === 'DAILY',
  )?.latestEndTime;
  if (!end) throw new Error(`No daily freshness for ${set}`);
  return end;
}

/** One daily query over `days` days ending at the freshness date. */
export async function queryDaily(
  headers: Record<string, string>,
  set: string,
  opts: {
    metrics: string[];
    dimensions?: string[];
    days: number;
    filter?: string;
  },
): Promise<MetricsRow[]> {
  const end = await latestEnd(headers, set);
  const res = await playRequest<{ rows?: MetricsRow[] }>(
    `${base}/${set}:query`,
    {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        timelineSpec: {
          aggregationPeriod: 'DAILY',
          startTime: shiftDays(end, -opts.days),
          endTime: end,
        },
        dimensions: opts.dimensions ?? [],
        metrics: opts.metrics,
        filter: opts.filter ?? '',
        pageSize: 1000,
      }),
    },
  );
  return res?.rows ?? [];
}
