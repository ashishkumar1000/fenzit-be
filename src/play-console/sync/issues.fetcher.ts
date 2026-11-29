import { PLAY_PACKAGE_NAME, REPORTING_API, playRequest } from '../play-http';

interface ApiIssue {
  name?: string;
  type?: string;
  cause?: string;
  location?: string;
  distinctUsers?: string;
  errorReportCount?: string;
  lastErrorReportTime?: string;
  issueUri?: string;
  firstAppVersion?: { versionCode?: string };
  lastAppVersion?: { versionCode?: string };
}

export interface IssueRow {
  type: string | null;
  cause: string | null;
  location: string | null;
  users: number;
  reports: number;
  lastSeen: string | null;
  firstVersionCode: string | null;
  lastVersionCode: string | null;
  /** Only ever an https://play.google.com link; anything else is dropped. */
  link: string | null;
}

const PLAY_LINK = /^https:\/\/play\.google\.com\//;

/** Top crash and ANR clusters of the last 7 days, by users affected. */
export async function fetchIssues(
  h: Record<string, string>,
): Promise<IssueRow[]> {
  const end = new Date();
  end.setUTCMinutes(0, 0, 0); // the API wants hour-aligned UTC
  const start = new Date(end.getTime() - 7 * 86_400_000);
  // `interval` is a message, so its fields go in as dotted primitive params.
  const at = (key: string, d: Date): Array<[string, string]> => [
    [`${key}.year`, String(d.getUTCFullYear())],
    [`${key}.month`, String(d.getUTCMonth() + 1)],
    [`${key}.day`, String(d.getUTCDate())],
    [`${key}.hours`, String(d.getUTCHours())],
  ];
  const qs = new URLSearchParams([
    ...at('interval.startTime', start),
    ...at('interval.endTime', end),
    ['filter', 'errorIssueType = CRASH OR errorIssueType = ANR'],
    ['orderBy', 'distinctUsers desc'],
    ['pageSize', '20'],
  ]);
  const res = await playRequest<{ errorIssues?: ApiIssue[] }>(
    `${REPORTING_API}/apps/${PLAY_PACKAGE_NAME}/errorIssues:search?${qs}`,
    { headers: h },
  );
  return (
    (res?.errorIssues ?? [])
      .map((i) => ({
        type: i.type ?? null,
        cause: i.cause ?? null,
        location: i.location ?? null,
        users: Number(i.distinctUsers) || 0,
        reports: Number(i.errorReportCount) || 0,
        lastSeen: i.lastErrorReportTime ?? null,
        firstVersionCode: i.firstAppVersion?.versionCode ?? null,
        lastVersionCode: i.lastAppVersion?.versionCode ?? null,
        link: i.issueUri && PLAY_LINK.test(i.issueUri) ? i.issueUri : null,
      }))
      // orderBy is asked of Google too; sorting here keeps the order if it is ignored.
      .sort((a, b) => b.users - a.users)
  );
}
