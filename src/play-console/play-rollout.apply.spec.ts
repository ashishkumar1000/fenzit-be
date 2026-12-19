import { HttpException } from '@nestjs/common';
import { RolloutDto } from './dto/rollout.dto';
import { apply } from './play-rollout.service';

const CODE = 10410;
const run = (status: string, fraction?: number, extra = {}) => ({
  versionCodes: [String(CODE)],
  status,
  ...(fraction === undefined ? {} : { userFraction: fraction }),
  ...extra,
});
const dto = (
  action: RolloutDto['action'],
  userFraction?: number,
  expectedVersionCode = CODE,
): RolloutDto => ({ action, userFraction, expectedVersionCode });
const statusOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as HttpException).getStatus();
  }
  return 0;
};

describe('apply — production rollout transitions', () => {
  it('raises the share and keeps notes and priority untouched', () => {
    const r = run('inProgress', 0.2, {
      inAppUpdatePriority: 3,
      releaseNotes: [{ text: 'x' }],
    });
    const out = apply([r], dto('set_fraction', 0.5));
    expect(out.changed).toBe(true);
    expect(out.to).toMatchObject({
      userFraction: 0.5,
      inAppUpdatePriority: 3,
      releaseNotes: [{ text: 'x' }],
    });
  });

  it('same share again is a no-op (nothing is written to Google)', () => {
    expect(
      apply([run('inProgress', 0.2)], dto('set_fraction', 0.2)).changed,
    ).toBe(false);
  });

  it('refuses to lower the share (422)', () => {
    expect(
      statusOf(() => apply([run('inProgress', 0.5)], dto('set_fraction', 0.2))),
    ).toBe(422);
  });

  it('refuses a share change without a share (422)', () => {
    expect(
      statusOf(() => apply([run('inProgress', 0.5)], dto('set_fraction'))),
    ).toBe(422);
  });

  it('refuses a share change while halted (422)', () => {
    expect(
      statusOf(() => apply([run('halted', 0.2)], dto('set_fraction', 0.5))),
    ).toBe(422);
  });

  it('halts a running release; halting a halted one is a no-op', () => {
    const out = apply([run('inProgress', 0.2)], dto('halt'));
    expect(out).toMatchObject({
      changed: true,
      to: { status: 'halted', userFraction: 0.2 },
    });
    expect(apply([run('halted', 0.2)], dto('halt')).changed).toBe(false);
  });

  it('halt and complete take no share (422)', () => {
    expect(
      statusOf(() => apply([run('inProgress', 0.2)], dto('halt', 0.3))),
    ).toBe(422);
    expect(
      statusOf(() => apply([run('inProgress', 0.2)], dto('complete', 0.3))),
    ).toBe(422);
  });

  it('resumes a halted release at its old share, or a higher one', () => {
    expect(apply([run('halted', 0.2)], dto('resume')).to).toMatchObject({
      status: 'inProgress',
      userFraction: 0.2,
    });
    expect(apply([run('halted', 0.2)], dto('resume', 0.4)).to).toMatchObject({
      userFraction: 0.4,
    });
  });

  it('resume below the current share is refused (422)', () => {
    expect(
      statusOf(() => apply([run('halted', 0.5)], dto('resume', 0.1))),
    ).toBe(422);
  });

  it('resume of a release already running with no share is a no-op', () => {
    expect(apply([run('inProgress', 0.2)], dto('resume')).changed).toBe(false);
  });

  it('resume of a halted release with no current share and no new share is refused (422)', () => {
    expect(statusOf(() => apply([run('halted')], dto('resume')))).toBe(422);
  });

  it('completes: drops the share and replaces the old full release', () => {
    const old = { versionCodes: ['10300'], status: 'completed' };
    const out = apply([old, run('inProgress', 0.2)], dto('complete'));
    expect(out.changed).toBe(true);
    expect(out.releases).toEqual([
      { versionCodes: [String(CODE)], status: 'completed' },
    ]);
  });

  it('complete on a release that is already completed is a no-op', () => {
    expect(apply([run('completed')], dto('complete')).changed).toBe(false);
  });

  it('a page showing another release than the live rollout gets 409', () => {
    expect(
      statusOf(() =>
        apply([run('inProgress', 0.2)], dto('set_fraction', 0.5, 99999)),
      ),
    ).toBe(409);
  });

  it('no rollout at all (everything completed) gets 409 for a share change', () => {
    expect(
      statusOf(() => apply([run('completed')], dto('set_fraction', 0.5))),
    ).toBe(409);
  });

  it('does not mutate the releases it was given', () => {
    const rel = [run('inProgress', 0.2)];
    const copy = JSON.parse(JSON.stringify(rel)) as unknown;
    apply(rel, dto('set_fraction', 0.6));
    expect(rel).toEqual(copy);
  });
});
