import { Parser } from "htmlparser2";
import { unstable_cache } from "next/cache";
import snapshot from "./github-contributions.snapshot.json";

export type ContributionCalendar = typeof snapshot;
export const initialContributions: ContributionCalendar = snapshot;
const dayMs = 86_400_000;

/** GitHub's anonymous profile fragment links each colored cell to its English count tooltip. */
export function parsePublicCalendar(html: string, now = new Date()): ContributionCalendar {
  const cells = new Map<string, { id: string; level: number }>();
  const counts = new Map<string, number>();
  let tooltipId: string | undefined;
  let tooltipText = "";
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === "td" && attributes.id && attributes["data-date"] && /^[0-4]$/.test(attributes["data-level"] ?? "")) {
        cells.set(attributes["data-date"], { id: attributes.id, level: Number(attributes["data-level"]) });
      }
      if (name === "tool-tip") {
        tooltipId = attributes.for;
        tooltipText = "";
      }
    },
    ontext(text) { if (tooltipId) tooltipText += text; },
    onclosetag(name) {
      if (name !== "tool-tip" || !tooltipId) return;
      const match = /^\s*(no|\d{1,3}(?:,\d{3})+|\d+)\s+contributions?\b/i.exec(tooltipText);
      if (match) counts.set(tooltipId, match[1].toLowerCase() === "no" ? 0 : Number(match[1].replaceAll(",", "")));
      tooltipId = undefined;
    },
  });
  parser.end(html);

  // The public page pads its first week and may roll over after UTC midnight.
  // Accept yesterday during that transition. An incomplete page must never become a zero-filled chart.
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const end = cells.has(new Date(today).toISOString().slice(0, 10)) ? today : today - dayMs;
  const result: ContributionCalendar = { login: snapshot.login, through: new Date(end).toISOString().slice(0, 10), counts: [], levels: [] };
  for (let offset = 364; offset >= 0; offset--) {
    const key = new Date(end - offset * dayMs).toISOString().slice(0, 10);
    const cell = cells.get(key);
    const count = cell && counts.get(cell.id);
    if (!cell || count === undefined || !Number.isSafeInteger(count)) throw new Error("Incomplete GitHub contribution calendar");
    result.counts.push(count);
    result.levels.push(cell.level);
  }
  return result;
}

const readCalendar = unstable_cache(async () => {
  const response = await fetch(`https://github.com/users/${snapshot.login}/contributions`, {
    headers: { Accept: "text/html", "Accept-Language": "en-US" },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) throw new Error(`GitHub calendar returned ${response.status}`);
  return parsePublicCalendar(await response.text());
}, ["public-github-calendar", snapshot.login], { revalidate: 6 * 60 * 60 });

let lastGood = initialContributions;
let retryAfter = 0;
let pending: Promise<ContributionCalendar> | undefined;

export async function getGitHubContributions(): Promise<ContributionCalendar> {
  if (Date.now() < retryAfter) return lastGood;
  // Share a cold read and keep the dated snapshot available on offline deployments.
  pending ??= readCalendar().then(calendar => {
    if (calendar.through >= lastGood.through) lastGood = calendar;
    return lastGood;
  }).catch(() => {
    retryAfter = Date.now() + 5 * 60_000;
    return lastGood;
  }).finally(() => { pending = undefined; });
  return pending;
}
