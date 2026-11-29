import { dateKey, dimensionOf, metricOf, queryDaily } from './reporting';

type Headers = Record<string, string>;

/** Rates arrive as fractions (0.0109 = 1.09%); the web multiplies for display. */
export interface VitalsPayload {
  crash: VitalsSeries;
  anr: VitalsSeries;
  slowStart: number | null;
  slowRendering: number | null;
}
interface VitalsSeries {
  /** rate = user-perceived (what Play's bad-behaviour line uses); rawRate = every crash/ANR. */
  daily: Array<{
    date: string;
    rate: number | null;
    rawRate: number | null;
    rate28d: number | null;
    users: number | null;
  }>;
  byVersion: Array<{
    versionCode: string;
    rate: number | null;
    users: number | null;
  }>;
}

async function series(
  h: Headers,
  set: string,
  prefix: 'crash' | 'anr',
): Promise<VitalsSeries> {
  const raw = prefix === 'crash' ? 'crashRate' : 'anrRate';
  const rate = `userPerceived${prefix === 'crash' ? 'Crash' : 'Anr'}Rate`;
  const metrics = [raw, rate, `${rate}28dUserWeighted`, 'distinctUsers'];
  // A row without a date cannot be placed on the chart, so it is skipped.
  const daily = (await queryDaily(h, set, { metrics, days: 28 })).filter(
    (r) => r.startTime,
  );
  const byVersion = await queryDaily(h, set, {
    metrics: [rate, 'distinctUsers'],
    dimensions: ['versionCode'],
    days: 7,
  }).then((rows) => rows.filter((r) => r.startTime));
  // Per-version rows come one per day; keep each version's newest day.
  const latest = new Map<string, (typeof byVersion)[number]>();
  for (const r of byVersion) {
    const v = dimensionOf(r, 'versionCode');
    const prev = v ? latest.get(v) : undefined;
    if (v && (!prev || dateKey(r.startTime!) > dateKey(prev.startTime!)))
      latest.set(v, r);
  }
  return {
    daily: daily.map((r) => ({
      date: dateKey(r.startTime!),
      rate: metricOf(r, rate),
      rawRate: metricOf(r, raw),
      rate28d: metricOf(r, `${rate}28dUserWeighted`),
      users: metricOf(r, 'distinctUsers'),
    })),
    byVersion: [...latest].map(([versionCode, r]) => ({
      versionCode,
      rate: metricOf(r, rate),
      users: metricOf(r, 'distinctUsers'),
    })),
  };
}

async function latestValue(
  h: Headers,
  set: string,
  metric: string,
  extra?: { dimensions: string[]; filter: string },
) {
  const rows = await queryDaily(h, set, {
    metrics: [metric],
    days: 1,
    ...extra,
  });
  return rows.length ? metricOf(rows[rows.length - 1], metric) : null;
}

export async function fetchVitals(h: Headers): Promise<VitalsPayload> {
  const [crash, anr, slowStart, slowRendering] = await Promise.all([
    series(h, 'crashRateMetricSet', 'crash'),
    series(h, 'anrRateMetricSet', 'anr'),
    // startType is a required dimension for this set; COLD is the one users notice.
    latestValue(h, 'slowStartRateMetricSet', 'slowStartRate28dUserWeighted', {
      dimensions: ['startType'],
      filter: 'startType = COLD',
    }).catch(() => null), // a side tile; it must not take crash/ANR down with it
    // This set is for games; Play answers 403 for other apps, so it is optional.
    latestValue(
      h,
      'slowRenderingRateMetricSet',
      'slowRenderingRate20Fps28dUserWeighted',
    ).catch(() => null),
  ]);
  return { crash, anr, slowStart, slowRendering };
}
