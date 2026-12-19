import { allowBodilessDelete } from './allow-bodiless-delete';

type Parser = (
  req: { method: string },
  body: Buffer,
  done: (err: Error | null, body?: unknown) => void,
) => void;

interface ParserHostLike {
  initialConfig: {
    bodyLimit?: number;
    onProtoPoisoning?: 'error' | 'remove' | 'ignore';
    onConstructorPoisoning?: 'error' | 'remove' | 'ignore';
  };
  getDefaultJsonParser: jest.Mock;
  removeContentTypeParser: jest.Mock;
  addContentTypeParser: jest.Mock;
  addHook: jest.Mock;
}

function harness(initialConfig: ParserHostLike['initialConfig'] = {}) {
  let ready: ((done: () => void) => void) | null = null;
  const defaultParser = jest.fn(
    (
      _req: { method: string },
      body: Buffer,
      done: (err: Error | null, body?: unknown) => void,
    ) => {
      try {
        done(null, JSON.parse(body.toString('utf-8')));
      } catch {
        done(new Error('Body cannot be empty'));
      }
    },
  );
  const host: ParserHostLike = {
    initialConfig,
    getDefaultJsonParser: jest.fn(() => defaultParser),
    removeContentTypeParser: jest.fn(),
    addContentTypeParser: jest.fn(),
    addHook: jest.fn((name: string, hook: (done: () => void) => void) => {
      if (name === 'onReady') ready = hook;
    }),
  };
  allowBodilessDelete(host as never);
  return {
    host,
    defaultParser,
    ready: () => {
      if (!ready) throw new Error('onReady hook not registered');
      return ready;
    },
  };
}

function runParser(parser: Parser, method: string, body: Buffer) {
  const done = jest.fn();
  parser({ method }, body, done);
  return done;
}

describe('allowBodilessDelete', () => {
  it('installs the parser swap only in the onReady hook', () => {
    const { host, ready } = harness({ bodyLimit: 2048 });
    expect(host.addHook).toHaveBeenCalledWith('onReady', expect.any(Function));
    expect(host.removeContentTypeParser).not.toHaveBeenCalled();
    expect(host.addContentTypeParser).not.toHaveBeenCalled();

    const done = jest.fn();
    ready()(done);

    expect(done).toHaveBeenCalledTimes(1);
    expect(host.removeContentTypeParser).toHaveBeenCalledWith(
      'application/json',
    );
    expect(host.getDefaultJsonParser).toHaveBeenCalledWith('error', 'error');
    expect(host.addContentTypeParser).toHaveBeenCalledWith(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 2048 },
      expect.any(Function),
    );
  });

  it('forwards configured prototype-poisoning handling to the default parser', () => {
    const { host, ready } = harness({
      onProtoPoisoning: 'remove',
      onConstructorPoisoning: 'ignore',
    });
    ready()(jest.fn());
    expect(host.getDefaultJsonParser).toHaveBeenCalledWith('remove', 'ignore');
  });

  it('turns an empty DELETE body into undefined without calling the JSON parser', () => {
    const { host, defaultParser, ready } = harness();
    ready()(jest.fn());
    const parser = host.addContentTypeParser.mock.calls[0][2] as Parser;

    const done = runParser(parser, 'DELETE', Buffer.alloc(0));

    expect(done).toHaveBeenCalledWith(null, undefined);
    expect(defaultParser).not.toHaveBeenCalled();
  });

  it('delegates a DELETE with a JSON body to the default parser', () => {
    const { host, defaultParser, ready } = harness();
    ready()(jest.fn());
    const parser = host.addContentTypeParser.mock.calls[0][2] as Parser;
    const req = { method: 'DELETE' };
    const body = Buffer.from('{"reason":"x"}');
    const done = jest.fn();

    parser(req, body, done);

    expect(defaultParser).toHaveBeenCalledWith(req, body, done);
    expect(done).toHaveBeenCalledWith(null, { reason: 'x' });
  });

  it('still sends empty or malformed POST/PUT/PATCH bodies to the default parser', () => {
    const { host, defaultParser, ready } = harness();
    ready()(jest.fn());
    const parser = host.addContentTypeParser.mock.calls[0][2] as Parser;

    for (const method of ['POST', 'PUT', 'PATCH']) {
      const done = runParser(parser, method, Buffer.alloc(0));
      expect(done.mock.calls[0][0]).toBeInstanceOf(Error);
    }
    expect(defaultParser).toHaveBeenCalledTimes(3);

    const badDelete = runParser(parser, 'DELETE', Buffer.from('{bad'));
    expect(badDelete.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
