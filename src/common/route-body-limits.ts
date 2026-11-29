/**
 * Raises Fastify's 1 MiB body limit for a few named routes only (plan 4 P12).
 * Nest has no per-route bodyLimit option, so an `onRoute` hook sets it while
 * the route is registered. Call before `app.listen()`.
 */
interface RouteHost {
  addHook(
    name: 'onRoute',
    hook: (route: {
      method: string | string[];
      url: string;
      bodyLimit?: number;
    }) => void,
  ): unknown;
}

/** Employee import JSON bodies: 500 rows × 20 cells, long cells allowed, fits in 3 MB. */
const IMPORT_JSON_LIMIT = 3 * 1024 * 1024;

const LIMITS: { method: string; suffix: string; bytes: number }[] = [
  {
    method: 'POST',
    suffix: '/members/import/validate',
    bytes: IMPORT_JSON_LIMIT,
  },
  {
    method: 'POST',
    suffix: '/members/import/error-rows',
    bytes: IMPORT_JSON_LIMIT,
  },
  {
    method: 'POST',
    suffix: '/members/import/commit',
    bytes: IMPORT_JSON_LIMIT,
  },
];

export function applyRouteBodyLimits(fastify: RouteHost): void {
  fastify.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const hit = LIMITS.find(
      (l) => methods.includes(l.method) && route.url.endsWith(l.suffix),
    );
    if (hit) route.bodyLimit = hit.bytes;
  });
}
