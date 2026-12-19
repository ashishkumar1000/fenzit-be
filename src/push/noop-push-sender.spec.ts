import { NoopPushSender } from './noop-push-sender';
import type { PushMessage } from './push-sender.port';

describe('NoopPushSender', () => {
  it('reports every message delivered without touching a network', async () => {
    const messages: PushMessage[] = [
      {
        token: 'tok-a',
        title: 'New job assigned',
        body: 'JB-1',
        data: { type: 'job.assigned' },
      },
      {
        token: 'tok-b',
        title: 'Report ready',
        body: '',
        data: { type: 'report_ready' },
      },
    ];

    await expect(new NoopPushSender().sendEach(messages)).resolves.toEqual([
      { message: messages[0], error: null },
      { message: messages[1], error: null },
    ]);
  });

  it('returns an empty outcome list for an empty batch', async () => {
    await expect(new NoopPushSender().sendEach([])).resolves.toEqual([]);
  });
});
