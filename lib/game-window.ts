/** ET wall-clock parts; en-US/New_York keeps DST correct without a library. */
function easternParts(now: Date): { date: string; weekday: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: get("weekday"),
    // "24" appears for midnight in some ICU versions.
    hour: parseInt(get("hour"), 10) % 24,
  };
}

/** Night games run past midnight ET; until this hour, it is still last night. */
const NIGHT_ENDS_HOUR = 3;
const NIGHT_MS = NIGHT_ENDS_HOUR * 3_600_000;

/** Earliest a game can start: 9:30am ET abroad on Sundays, else early afternoon. */
const firstKickoffHour = (weekday: string) => (weekday === "Sun" ? 9 : 12);

export interface ScheduledGame {
  week: number;
  status: string;
  date?: string | null;
}

/**
 * The week whose NFL games are on right now, from the real schedule, or null.
 * Covers what a list of weekday windows cannot: holidays, Fridays, Saturdays
 * in December, and a night game that ends after midnight.
 *
 * Sleeper's schedule has dates and statuses but no kickoff times, so a game
 * counts from the earliest hour it could start on its date until Sleeper marks
 * it complete. The date bound keeps one stuck status from holding it open.
 */
export function openGameWeek(games: readonly ScheduledGame[], now: Date = new Date()): number | null {
  const night = easternParts(new Date(now.getTime() - NIGHT_MS));
  const { date, weekday, hour } = easternParts(now);
  const afterMidnight = night.date !== date;
  const open = games.filter((g) => {
    if (g.status === "complete" || g.status === "canceled" || g.date !== night.date) return false;
    return g.status !== "pre_game" || afterMidnight || hour >= firstKickoffHour(weekday);
  });
  return open.length > 0 ? Math.max(...open.map((g) => g.week)) : null;
}

/**
 * Whether a moment plausibly falls inside NFL game hours: the browser's cheap
 * "is it worth asking the server" check (nav live pill, matchup score), and the
 * server's fallback when the schedule is down. Deliberately broad and
 * season-blind. The server's own answer comes from openGameWeek, and the
 * islands stop polling as soon as it says no games are on.
 *
 * Deliberately NOT LEAGUE_TIME_ZONE (lib/time-zone.ts): kickoff times are
 * defined in America/New_York as a fact about the NFL, not about where our
 * members live. Do not "finish the job" here.
 *
 * Windows (ET): Sunday from 9am, Thursday, Friday and Saturday from noon,
 * Monday from 1pm (holiday doubleheaders), Wednesday from 1pm (openers and
 * Christmas), each until 3am.
 */
export function isPlausibleGameWindow(now: Date = new Date()): boolean {
  const night = easternParts(new Date(now.getTime() - NIGHT_MS));
  const { date, hour } = easternParts(now);
  if (night.weekday === "Tue") return false;
  if (night.date !== date) return true;
  if (night.weekday === "Mon" || night.weekday === "Wed") return hour >= 13;
  return hour >= firstKickoffHour(night.weekday);
}
