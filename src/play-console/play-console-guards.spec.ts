import 'reflect-metadata';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { AdminPlayController } from './admin-play.controller';
import { AdminConfigController } from '../admin-config/admin-config.controller';

/** The permissions a route declares with @Can, read from its metadata. */
const canOf = (target: object, method: string): string[] =>
  Reflect.getMetadata(
    CAN_KEY,
    (target as Record<string, unknown>)[method] as object,
  ) ?? [];

/**
 * Pins which permission each Play and roadblock route demands. The grant table
 * is tested elsewhere; this catches a route whose guard is dropped or widened.
 */
describe('play console route guards (epic 28)', () => {
  const play = AdminPlayController.prototype;
  const config = AdminConfigController.prototype;

  it.each(['overview', 'vitals', 'listReviews', 'refresh'])(
    '%s needs play_console.read only',
    (method) => {
      expect(canOf(play, method)).toEqual(['play_console.read']);
    },
  );

  it.each(['reply', 'updateRollout'])(
    '%s (a write to Google Play) needs play_console.manage, not read',
    (method) => {
      expect(canOf(play, method)).toEqual(['play_console.manage']);
    },
  );

  it.each(['getAppRoadblocks', 'saveAppRoadblocks'])(
    '%s needs app_config.manage',
    (method) => {
      expect(canOf(config, method)).toEqual(['app_config.manage']);
    },
  );
});
