import { FASTIFY_ROUTER_OPTIONS } from './fastify-adapter-options';

describe('FASTIFY_ROUTER_OPTIONS', () => {
  it('matches trailing slashes and allows 256-char params to reach pipes', () => {
    expect(FASTIFY_ROUTER_OPTIONS).toEqual({
      ignoreTrailingSlash: true,
      maxParamLength: 256,
    });
  });
});
