import { timeStringToMinutes } from './day-context';

describe('timeStringToMinutes', () => {
  it('parses HH:MM and HH:MM:SS values to minutes of day', () => {
    expect(timeStringToMinutes('00:00')).toBe(0);
    expect(timeStringToMinutes('09:30:00')).toBe(570);
    expect(timeStringToMinutes('23:59')).toBe(1439);
  });

  it('throws a clear error for unparseable time values', () => {
    expect(() => timeStringToMinutes('not-a-time')).toThrow(
      'Unparseable time value: not-a-time',
    );
    expect(() => timeStringToMinutes('10:xx')).toThrow(
      'Unparseable time value: 10:xx',
    );
    expect(() => timeStringToMinutes('')).toThrow('Unparseable time value: ');
  });
});
