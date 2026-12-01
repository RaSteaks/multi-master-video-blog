/**
 * A stored YYYY-MM-DD as a long Chinese date, figure and unit pairs ("2026", "年"),
 * so the page can set only the figures in the monospace face. Month and day drop
 * their leading zero; the year is left out when the reader already has it.
 */
export function chineseDateParts(isoDate: string, includeYear = true): [string, string][] {
  const [year, month, day] = isoDate.split("-");
  const parts: [string, string][] = [[String(Number(month)), "月"], [String(Number(day)), "日"]];
  return includeYear ? [[year, "年"], ...parts] : parts;
}

/** An update date repeats its year only when it differs from the publication year. */
export function updateShowsYear(published: string | null, updated: string) {
  return published?.slice(0, 4) !== updated.slice(0, 4);
}
