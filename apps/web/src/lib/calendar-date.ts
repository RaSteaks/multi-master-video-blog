/**
 * YYYY-MM-DD as the CMS stored it. Its dates are wall-clock time, so converting
 * through a time zone could only move the day (the contact strip reads MM-DD the same way).
 */
export function calendarDate(value: string | null | undefined) {
  return value?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
}
