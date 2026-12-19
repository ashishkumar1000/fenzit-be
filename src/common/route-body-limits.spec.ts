import { applyRouteBodyLimits } from './route-body-limits';

type OnRouteHook = (route: {
  method: string | string[];
  url: string;
  bodyLimit?: number;
}) => void;

function harness(): OnRouteHook {
  let hook: OnRouteHook | null = null;
  applyRouteBodyLimits({
    addHook: jest.fn((name: string, cb: OnRouteHook) => {
      if (name === 'onRoute') hook = cb;
    }),
  });
  if (!hook) throw new Error('onRoute hook not registered');
  return hook;
}

const IMPORT_LIMIT = 3 * 1024 * 1024;

describe('applyRouteBodyLimits', () => {
  it('raises the limit to 3 MiB for the three employee-import POST routes', () => {
    const onRoute = harness();
    for (const suffix of [
      '/members/import/validate',
      '/members/import/error-rows',
      '/members/import/commit',
    ]) {
      const route = { method: 'POST', url: `/api/v1${suffix}` };
      onRoute(route);
      expect(route).toMatchObject({ bodyLimit: IMPORT_LIMIT });
    }
  });

  it('matches suffixes on full nested URLs and method arrays containing POST', () => {
    const onRoute = harness();
    const route = {
      method: ['GET', 'POST'],
      url: '/api/v1/tenants/t-1/members/import/commit',
    };
    onRoute(route);
    expect(route).toMatchObject({ bodyLimit: IMPORT_LIMIT });
  });

  it('leaves non-matching methods, paths and other body limits untouched', () => {
    const onRoute = harness();
    const getRoute = {
      method: 'GET',
      url: '/api/v1/members/import/commit',
    };
    const otherRoute = {
      method: 'POST',
      url: '/api/v1/members/import/preview',
      bodyLimit: 1024,
    };
    onRoute(getRoute);
    onRoute(otherRoute);
    expect(getRoute).not.toHaveProperty('bodyLimit');
    expect(otherRoute.bodyLimit).toBe(1024);
  });
});
