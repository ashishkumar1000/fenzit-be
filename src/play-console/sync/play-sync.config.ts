/**
 * When the background Play sync runs. Edit here to change it.
 * Kept to quiet hours so Google calls never compete with peak traffic.
 * Staff can still press "Refresh" on the dashboard at any time.
 */
export const PLAY_SYNC_SCHEDULE = {
  /** IANA timezone the hours below are read in. */
  timeZone: 'Asia/Kolkata',
  /** Hours of the day (0-23) to run at. One or two entries is plenty. */
  hours: [0, 3],
};
