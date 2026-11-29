import { PLAY_PACKAGE_NAME, REPORTING_API, playRequest } from '../play-http';
import { ApiDateTime, dateKey } from './reporting';

interface ApiAnomaly {
  metricSet?: string;
  timelineSpec?: { startTime?: ApiDateTime; endTime?: ApiDateTime };
  metric?: { metric?: string; decimalValue?: { value?: string } };
}

export interface AnomalyRow {
  /** e.g. "crashRateMetricSet" */
  metricSet: string | null;
  metric: string | null;
  value: number | null;
  startDate: string | null;
}

/** Spikes Play detected in the last 28 days (still open or recently over). */
export async function fetchAnomalies(
  h: Record<string, string>,
): Promise<AnomalyRow[]> {
  const since = new Date(Date.now() - 28 * 86_400_000).toISOString();
  const qs = new URLSearchParams({
    filter: `activeBetween("${since}", UNBOUNDED)`,
  });
  const res = await playRequest<{ anomalies?: ApiAnomaly[] }>(
    `${REPORTING_API}/apps/${PLAY_PACKAGE_NAME}/anomalies?${qs}`,
    { headers: h },
  );
  return (res?.anomalies ?? []).map((a) => {
    const raw = a.metric?.decimalValue?.value;
    const start = a.timelineSpec?.startTime;
    return {
      metricSet: a.metricSet?.split('/').pop() ?? null,
      metric: a.metric?.metric ?? null,
      value:
        raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null,
      startDate: start ? dateKey(start) : null,
    };
  });
}
